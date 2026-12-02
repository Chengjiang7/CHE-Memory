// Alias rows do not own object IDs; duplicate source anchors remain ambiguous.
const aliasEvidenceKey=o=>typeof o?.entity==='string'&&typeof o?.alias==='string'?`alias-evidence:${JSON.stringify([o.entity,o.alias,o.quoteTurn,o.quote])}`:null;
import {prepareCognitiveChange,organizationEventId,organizationCheckpoint,nextOrganizationBatch,pendingOrganizationBatches,organizationUnitOf} from './cognitive-change.mjs';
import {createControlBindings,rebindControlEvents} from './control-bindings.mjs';
// [V6 ARCH-NOTE] Native Tiered 与 Native Semantic 的持久化桥，V6 核心读写集中于 semantic 分支。
// runNativeSemantic 负责从源快照/已提交记录恢复窗口、模型形成/演化、生成语义记录并 CAS 提交；readNativeSemantic 构造版本化读缓存及认知投影。
// championSnapshot 保留已形成 turn 编号并附加未形成尾部；源 ID/版本才是跨快照稳定引用，turn 仅是视图地址。
// recordSemanticTopic/Identity/Organization 是控制事件写入路径；semanticTransactionGuard/semanticMaintenanceGuard 为 FileStore 注入业务校验。
// 不要只改投影而不检查持久化、重放、历史截面及 benchmark 的 organization-replay。
import {readCut} from './source-evidence.mjs';
import {revisionGraph} from './knowledge-revisions.mjs';
import {indexReader,ledgerReader} from './read-only-snapshot.mjs';
import {inferenceTypes} from './dependency-versions.mjs';
import {changedDependencies} from './dependency-graph.mjs';
import {projectSemantic,assertProjectionTransition} from './semantic-projection.mjs';
import {organizationSettlement,organizationPending} from './organization-settlement.mjs';
import {planOrganization,organizationBatches} from './organization.mjs';
import {CONTROL_CLASS,controlKey,controlEntry,sourceIdentity} from '../../../memory-filestore/src/domain/cognition-control.mjs';
import {projectIntention} from './prospective-state.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {refKey} from '../../../memory-filestore/src/storage/ledger.mjs';
import {headVersion,applyCommit,sourceKey,putStateRecord,referentClassRecords} from '../../../memory-filestore/src/storage/state.mjs';
import {TIERED_CLASS,tieredId,tieredTurnId,tieredAttributes,tieredSource,tieredSourceMetadata} from '../../../memory-filestore/src/domain/tiered-dream.mjs';
import {TieredDreamEngine,tieredDay,resolveTieredOptions,TIERED_DREAM_DEFAULTS} from './tiered-dream.mjs';
import {SemanticLedger,SEMANTIC_DEFAULTS} from './semantic-ledger.mjs';
import {buildKnowledgeIndex} from './knowledge-access.mjs';
import {RetrievalWorkspace} from '../retrieval/workspace.mjs';
import {VisibleLexical} from '../retrieval/retrieval-v53.mjs';
import {ClaimIndex} from '../retrieval/claim-index.mjs';
import {timestamp as timestampOf} from '../retrieval/query-context.mjs';
import os from 'node:os';
import {SEMANTIC_CLASS,SEMANTIC_RECORD_SCHEMA,semanticId,semanticEpoch,semanticGen,semanticAttributes,semanticTurnTexts,spanText,quoteHash,validEvidenceSpan,validateSemanticRecord} from '../../../memory-filestore/src/domain/semantic-record.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
const schema='che.tiered-dream.ledger/v1';
const stable=x=>JSON.stringify(x);
export function nativeTieredOptions(profile){
 const c=profile.tieredDream;if(c===undefined)return null;
 if(!c||typeof c!=='object'||Array.isArray(c)||typeof c.enabled!=='boolean'||Object.keys(c).some(k=>k!=='enabled'&&!Object.hasOwn(TIERED_DREAM_DEFAULTS,k)))throw new Error('invalid tieredDream profile settings');
 if(c.enabled&&profile.semanticLedger?.enabled===true)throw new Error('semanticLedger and tieredDream are mutually exclusive');
 const opts=resolveTieredOptions(c);
 const caps={dailyConcurrency:16,maxCallsPerSync:2048,maxBatchRounds:128,maxDailyChunkTurns:2000,maxDailyInputBytes:2097152,maxBatchInputBytes:2097152,maxAuditInputBytes:2097152,dailyMaxTokens:65536,batchMaxTokens:65536,auditMaxTokens:16384};
 for(const [k,max] of Object.entries(caps))if(opts[k]>max)throw new Error(`tiered setting ${k} exceeds ${max}`);
 return c.enabled?opts:null;
}
// All source IDs are stable across restarts and independent of arrival order. One
// verified user source = one engine observation. Assistant sources remain available
// to the ordinary RAG path, but cannot become attributed user facts.
function sourceSnapshot(store,execution,now,through){
 const subject=execution.subjectId,scope=execution.authorizedScope.memoryScopeId;
 const rows=[];const map=new Map();
 for(const b of store.state.sources.values()){
  if(b.subjectId!==subject||b.scopeId!==scope||through!==undefined&&b.recordedCommit>through)continue;
  const src=tieredSource(store.state,subject,scope,b.source);if(!src||!Number.isFinite(Date.parse(src.time))||Date.parse(src.time)>Date.parse(now))continue;
  const rec=store.state.records.get(refKey(b.result.ref));if(!store.canReadRecord(rec,execution,execution.authorizedScope))continue;
  const turn=tieredTurnId(b.source);if(map.has(turn))throw new Error('tiered source identity collision');
  const row={turn,time:src.time,user:src.role==='user'?src.text:'',assistant:src.role==='assistant'?src.text:'',role:src.role,source:b.source};map.set(turn,row);rows.push(row);
 }
 rows.sort((a,b)=>Date.parse(a.time)-Date.parse(b.time)||a.turn-b.turn);return {rows,map};
}
function span(entry,map){const src=map.get(entry.quoteTurn);const start=src?.[entry.sourceRole??'user']?.indexOf(entry.quote)??-1;if(start<0||!entry.quote)throw new Error('invalid quote at persistence');const {quote,...rest}=entry;return {...rest,quoteSpan:{start,end:start+quote.length,hash:hash(quote)}};}
function unspan(entry,map){const {quoteSpan,...rest}=entry;const src=map.get(rest.quoteTurn);if(!src||!quoteSpan)return null;const quote=src[rest.sourceRole??'user']?.slice(quoteSpan.start,quoteSpan.end);if(typeof quote!=='string')return null;if(hash(quote)!==quoteSpan.hash)return null;return {...rest,quote};}
function encodeEntry(entry,map,tier){const out=span(entry,map);if(tier==='archive')out.evolution=entry.evolution.map(x=>span(x,map));return out;}
function decodeEntry(entry,map,tier){if(!entry.turns.every(t=>map.has(t)))return null;const out=unspan(entry,map);if(!out)return null;if(tier==='archive'){out.evolution=entry.evolution.map(x=>unspan(x,map));if(out.evolution.some(x=>!x))return null;}return out;}
// Legacy Tiered daily extraction has a fixed source-digest denominator. Archive
// merge planning remains an internal bounded research strategy (not Native Semantic).
export function planTieredDaily({store,execution,opts,now,throughSequence}){
 const day=tieredDay(Date.parse(now),opts.timeZone),snapshot=sourceSnapshot(store,execution,now,throughSequence);
 return snapshot.rows.filter(r=>tieredDay(Date.parse(r.time),opts.timeZone)<day).map(r=>({id:hash(stable(['tiered_daily',r.source,r.time,r.user,r.assistant])),unitType:'tiered_daily',turn:r.turn,source:r.source,day:tieredDay(Date.parse(r.time),opts.timeZone),digest:hash(stable([r.time,r.user,r.assistant]))}));
}
export function observeTieredDaily(store,execution,units){
 const subject=execution.subjectId,scope=execution.authorizedScope,days=new Map();
 for(const [id,versions] of store.state.recordVersions){const rec=store.state.records.get(refKey({id,version:versions.at(-1)})),a=tieredAttributes(rec);if(a?.active&&a.tier==='day'&&rec.subjectId===subject&&rec.scope.memoryScopeId===scope.memoryScopeId&&store.canReadRecord(rec,execution,scope))days.set(a.key.slice(4),a.value?.digests??{});}
 return new Map(units.map(u=>[u.id,!tieredSource(store.state,subject,scope.memoryScopeId,u.source)?'superseded':days.get(u.day)?.[u.turn]===u.digest?'completed':'pending']));
}
export async function runNativeTiered({store,execution,opts,callModel,authorize,now=new Date().toISOString(),throughSequence}){
 const subject=execution.subjectId,scope=execution.authorizedScope,scopeId=scope.memoryScopeId;
 const currentDay=tieredDay(Date.parse(now),opts.timeZone);if(!currentDay)throw new Error('invalid dreaming time');
 const originalPolicy=stable(store.policyFor(subject,scopeId));const originalGeneration=store.generation;
 const guard=async()=>{await authorize();if(originalGeneration!==store.generation||originalPolicy!==stable(store.policyFor(subject,scopeId)))throw new Error('tiered scope changed');};
 await guard();
 const snapshot=sourceSnapshot(store,execution,now,throughSequence),currentSources=throughSequence===undefined?null:sourceSnapshot(store,execution,new Date(8640000000000000).toISOString()).map, old=new Map(),engine=new TieredDreamEngine(opts),state=engine.exportState();
 // One current record per object and day marker; no full archive snapshot per merge.
 for(const [id,versions] of store.state.recordVersions){const rec=store.state.records.get(refKey({id,version:versions.at(-1)})),a=tieredAttributes(rec);if(!a||rec.subjectId!==subject||rec.scope.memoryScopeId!==scopeId||!store.canReadRecord(rec,execution,scope))continue;old.set(a.key,{rec,a});if(!a.active)continue;
  if(a.tier==='meta'){Object.assign(state,a.value);continue;}
  if(a.tier==='day'){if(throughSequence!==undefined&&Object.keys(a.value?.digests??{}).some(n=>!snapshot.map.has(Number(n))&&currentSources.has(Number(n))))return {status:'completed',settlement:'superseded',reason:'newer_tiered_inputs_already_processed'};state.processedDays.push([a.key.slice(4),a.value]);continue;}
  // A source may disappear normally. Retain the immutable historical record,
  // but do not expose the derived content or send it back to a model.
  const e=decodeEntry(a.entry,snapshot.map,a.tier);if(e)state[a.tier==='daily'?'dailyEntries':'archiveEntries'].push(e);
 }
 engine.importState(state);
 const diag=await engine.sync({histTurns:snapshot.rows,histMs:snapshot.rows.map(x=>Date.parse(x.time)),eligible:new Set(snapshot.rows.map((_,i)=>i)),currentDay,callModel:async req=>{await guard();const raw=await callModel(req);await guard();return raw;},tag:'native-tiered'});
 const result=engine.exportState(), desired=new Map();
 const put=(key,tier,value,refs=[])=>desired.set(key,{attributes:{schema,key,tier,active:true,...value},refs});
 const {dailyEntries,archiveEntries,processedDays,...meta}=result;
 put('meta','meta',{value:meta});for(const [day,v] of processedDays)put('day:'+day,'day',{value:v});
 for(const [tier,entries] of [['daily',dailyEntries],['archive',archiveEntries]])for(const e of entries){const refs=e.turns.map(t=>snapshot.map.get(t)?.source);if(refs.some(x=>!x))throw new Error('tiered source missing');put(`${tier}:${e.id}`,tier,{entry:encodeEntry(e,snapshot.map,tier),timeZone:opts.timeZone},refs);}
 // Do not retire or overwrite derivatives hidden merely by a later permission/retention change.
 for(const [key,{a}] of old)if(a.active&&['daily','archive'].includes(a.tier)&&!desired.has(key)&&decodeEntry(a.entry,snapshot.map,a.tier))desired.set(key,{attributes:{schema,key,tier:a.tier,active:false},refs:[]});
 const recordChanges=[],expectedVersions=[];
 for(const [key,{attributes,refs}] of desired){const prior=old.get(key);if(prior&&stable(prior.a)===stable(attributes)&&stable(prior.rec.sourceRefs)===stable(refs))continue;
  const id=tieredId(subject,scopeId,key),head=prior?.rec.ref.version??0;
  // A stale or inaccessible previous record cannot be overwritten by a guessed version.
  if(head!==headVersion(store.state,id))throw new Error('tiered version conflict');
  recordChanges.push({ref:{id,version:head+1},subjectId:subject,scope,world:'internal',sourceRefs:refs,payload:{kind:'referent',class:TIERED_CLASS,stableEntityId:id,displayNames:[],attributes},valid:{},commitSequence:0});expectedVersions.push({id,version:head});
 }
 await guard();
 // No model calls while holding the writer. A single atomic Ledger commit contains
 // staging retirement, archive revisions and processing markers, with CAS.
 if(recordChanges.length)await store.port.apply({draftId:'tiered-'+randomUUID(),actorId:execution.caller.instanceId,authorityRef:execution.grantRef,expectedVersions,sourceEvidence:recordChanges.flatMap(r=>r.sourceRefs),recordChanges,relationChanges:[],purpose:'correct: tiered dream consolidation'},execution);
 return {...diag,committedRecords:recordChanges.length,engine:'ledger-native',status:diag.status==='unchanged'?'completed':diag.status};
}

// Read-only projection from the same authorized committed records. Rebuild on
// demand so retention, revision and restart cannot leave stale active entries.
export function readNativeIntentions(store,execution,now){
 const {rows,map}=sourceSnapshot(store,execution,now),subject=execution.subjectId,scope=execution.authorizedScope,scopeId=scope.memoryScopeId,out=[];
 for(const [id,versions] of store.state.recordVersions){const record=store.state.records.get(refKey({id,version:versions.at(-1)})),a=tieredAttributes(record);
  if(!a?.active||!['daily','archive'].includes(a.tier)||record.subjectId!==subject||record.scope.memoryScopeId!==scopeId||!store.canReadRecord(record,execution,scope))continue;
  const entry=decodeEntry(a.entry,map,a.tier);if(!entry)continue;
  const day=tieredDay(Date.parse(now),a.timeZone),projected=projectIntention(entry,a.tier,day);if(!projected)continue;
  out.push({...projected,ref:record.ref,sourceRefs:record.sourceRefs,scopeId,quote:entry.quote,sourceRole:entry.sourceRole});
 }return out;
}

// ---------------------------------------------------------------- Semantic Ledger (encyclopedia plan S7)
// Product write/read path of the V6 Semantic Ledger on the same pure-file Ledger (record class
// che.memory.semantic-ledger, see memory-filestore/src/domain/semantic-record.mjs). The engine's exportState()
// is persisted as meta / win:<k> / evo:<w> records; restart re-imports exactly that state.
// Turns: sources are paired in (time, id) order: a user source opens a turn, the assistant sources that follow
// it are joined into its assistant text. Turn numbers are fixed once their window is formed; only sources after
// the persisted formation frontier are ever numbered (a late/back-filled or deleted source is never re-formed),
// and the newest turn stays open (unformed) until a later user source closes it.
const SEMANTIC_CAPS={maxTokens:65536,maxWindowBytes:2097152,maxRowsPerWindow:256,maxDigest:512,maxEntities:1024,evolveNew:1024,evolveRelated:1024};
const SL_BASE=['objects','links','states','aliases'];
// F1-B2: formation is the registry key knowledge.formation. A profile opts in through `features` ({preset, overrides})
// and/or the legacy `semanticLedger.enabled`, which maps onto that key (conflicting explicit values are an error).
// A profile with neither stays off (no implicit preset D for an un-migrated profile). With `features`, the registry
// also supplies knowledge.formationMaxTokens and knowledge.evolution unless semanticLedger states them.
import {resolveFeatures} from '../runtime/feature-registry.mjs';
export function nativeSemanticOptions(profile){
 const c=profile.semanticLedger;if(c===undefined&&profile.features===undefined)return null;
 if(c!==undefined&&(!c||typeof c!=='object'||Array.isArray(c)||typeof c.enabled!=='boolean'||Object.keys(c).some(k=>k!=='enabled'&&!Object.hasOwn(SEMANTIC_DEFAULTS,k))))throw new Error('invalid semanticLedger profile settings');
 const features=resolveFeatures({profile}); // throws FeatureError (every violated rule)
 const enabled=features['knowledge.formation'];
 if(enabled&&profile.tieredDream?.enabled===true)throw new Error('semanticLedger and tieredDream are mutually exclusive');
 const {enabled:_legacy,...settings}=c??{};
 if(profile.features!==undefined){
  if(settings.maxTokens===undefined)settings.maxTokens=features['knowledge.formationMaxTokens'];
  if(!features['knowledge.evolution']){settings.evolveNew=0;settings.evolveRelated=0;}
 }
 for(const [k,max] of Object.entries(SEMANTIC_CAPS))if(settings[k]!==undefined&&settings[k]>max)throw new Error(`semantic setting ${k} exceeds ${max}`);
 const opts=new SemanticLedger(settings).opts; // validates every setting
 return enabled?opts:null;
}
const plainItem=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const itemTurnsOf=x=>[...(Array.isArray(x.turns)?x.turns:[]),...(x.quoteTurn!==undefined&&x.quoteTurn!==null?[x.quoteTurn]:[])];
// Item references by collection (transfer objects carry party NAMES in from/to, never ids).
// [V6 ARCH-NOTE] R1: one field-level reference contract for admission, cleanup and
// reformation. bindRef is raw model text; bound is the resolved object reference.
// Party names on transfer objects and alias strings are not record references.
const semanticReferenceFields=Object.freeze({
 objects:Object.freeze([['versionOf','objects',false],['viaState','states',false],['bound','objects',false]]),
 links:Object.freeze([['from','objects',true],['to','objects',true]]),
 states:Object.freeze([['target','objects',true]]),aliases:Object.freeze([])
});
const refsOf=(F,x)=>(Object.hasOwn(semanticReferenceFields,F)?semanticReferenceFields[F].filter(([f])=>f!=='bound').map(([f])=>x[f]):[x.target,x.versionOf,...(Array.isArray(x.members)?x.members:[])].filter(v=>typeof v==='string'&&/^[osl]\d+$/u.test(v))).filter(v=>typeof v==='string');
/** Item arrays of an engine state: the four v3 arrays plus any (future) array of window-stamped items. */
const itemFields=S=>[...SL_BASE,...Object.keys(S).filter(k=>!SL_BASE.includes(k)&&!['coverage','uncovered','transient','evolved'].includes(k)&&Array.isArray(S[k])&&S[k].length&&S[k].every(x=>plainItem(x)&&Number.isSafeInteger(x.window)))];
function decodeItem(x,texts){
 const out={};let lost=false;
 for(const [k,v] of Object.entries(x)){if(k!=='quoteSpan'){out[k]=structuredClone(v);continue;}const q=spanText(texts,x.quoteTurn,v);if(q===null)lost=true;out.quote=q;}
 return {item:out,lost};
}
function encodeItem(x,turnMap,refs,resolveSource){
 if(typeof x.quote!=='string')return x;
 const t=turnMap.get(x.quoteTurn);if(!t||t.dead)throw new Error('semantic quote turn missing at persistence');
 const roles=x.sourceRole?[x.sourceRole]:['user','assistant'];
 let span=null;
 for(const role of roles){
  const indices=role==='user'?(t.user===null?[]:[t.user]):role==='assistant'?t.assistant:[];
  const hits=[];
  for(const sourceIndex of indices){const source=resolveSource(refs[sourceIndex]);if(!source||source.role!==role)continue;const start=source.text.indexOf(x.quote);if(start>=0&&validEvidenceSpan(source.text,start,start+x.quote.length))hits.push({sourceIndex,role,start,end:start+x.quote.length,spanUnit:'utf16',hash:quoteHash(x.quote)});}
  if(hits.length>1)throw new Error('semantic quote matches multiple independent sources');
  if(hits.length){span=hits[0];break;}
 }
 if(!span)throw new Error('semantic quote is not verbatim in a single source');
 const out={};for(const [k,v] of Object.entries(x)){if(k==='quote')out.quoteSpan=span;else out[k]=v;}return out;
}
// [V6 ARCH-NOTE] Phase5: cache only the deterministic decode of an immutable record and
// its exact live source bodies. Retargeting, global closure and visibility still run on fresh rows.
// A bounded per-store LRU avoids unbounded retention of historical source material.
const semanticFragments=new WeakMap(),FRAGMENT_MAX_BYTES=32*1024*1024,FRAGMENT_MAX_RECORDS=512;
function fragmentCache(store){
 const stamp=stable([store.generation,store.state.deleted.size,store.state.deletedIds.size,store.state.expiredBodies?.size??0]);
 let c=semanticFragments.get(store);if(!c||c.stamp!==stamp||c.state!==store.state){c={stamp,state:store.state,rows:new Map(),bytes:0};semanticFragments.set(store,c);}return c;
}
function decodedFragment(store,rec,cache,metrics){
 const a=semanticAttributes(rec);if(a.schema!==SEMANTIC_RECORD_SCHEMA)throw Error('unsupported semantic ledger record schema; rebuild development data');
 const key=refKey(rec.ref),inputs=cache?rec.sourceRefs.map(r=>{const x=tieredSourceMetadata(store.state,rec.subjectId,rec.scope.memoryScopeId,r);return x?[x.body,x.role,x.time,x.binding.recordedCommit]:null;}):null;
 const previous=cache?.rows.get(key),same=(x,y)=>x===null||y===null?x===y:x.every((v,i)=>v===y[i]);
 if(previous?.rec===rec&&inputs.length===previous.inputs.length&&inputs.every((x,i)=>same(x,previous.inputs[i]))){cache.rows.delete(key);cache.rows.set(key,previous);metrics.reusedRecords++;return structuredClone(previous.fragment);}
 const texts=semanticTurnTexts(store.state,rec),turns=[],items=[];
 for(const t of a.turns){const tx=t.dead?null:texts.get(t.turn);turns.push([t.turn,tx?{time:tx.time,user:t.user===null?null:rec.sourceRefs[t.user],assistants:t.assistant.map(i=>rec.sourceRefs[i]),userText:tx.user,assistantText:tx.assistant}:null]);}
 for(const [F,list] of Object.entries(a.items))items.push([F,list.map(x=>({decoded:decodeItem(x,texts),quoteSpan:x.quoteSpan}))]);
 const fragment={turns,items};if(metrics)metrics.decodedRecords++;
 if(cache){if(previous){cache.bytes-=previous.bytes;cache.rows.delete(key);}const bytes=JSON.stringify(fragment).length*2+inputs.length*64;
  if(bytes<=FRAGMENT_MAX_BYTES){while(cache.rows.size>=FRAGMENT_MAX_RECORDS||cache.bytes+bytes>FRAGMENT_MAX_BYTES){const first=cache.rows.keys().next().value;cache.bytes-=cache.rows.get(first).bytes;cache.rows.delete(first);}cache.rows.set(key,{rec,inputs,fragment:structuredClone(fragment),bytes});cache.bytes+=bytes;}}
 return fragment;
}
/** Persisted semantic ledger of one scope -> engine state (null when nothing is formed yet), the live turn map,
 *  dead turns and per-wave evolution item counts. Objects citing an unreadable source are dropped here (and
 *  everything depending on them: links, S rows, versions), so no reader ever sees them.
 *  F1-A3/A4/A8: record ids carry the scope epoch and a per-key generation (semanticEpoch / semanticGen): a deleted meta
 *  opens a fresh epoch (rebuild from raw history), a deleted window/evolution record a fresh generation. Deleted
 *  windows are reported in `reform` (with `deleted` coverage for readers, so the window prefix survives); dead turns
 *  of a live window are `absent`, so a window whose last turn was deleted stays visible with its remaining turns. */
// [V6 ARCH-NOTE] 权威记录 -> 内存 Ledger 的恢复入口；历史 through 及来源有效性影响可见记录。修改记录编码必须联查 semanticDesired。
function loadSemantic(store,execution,{through,retryFailed=false,fragments,metrics}={}){
 const subject=execution.subjectId,scope=execution.authorizedScope,scopeId=scope.memoryScopeId,s=store.state;
 const epoch=semanticEpoch(s,subject,scopeId),versions=new Map(),gens=new Map();
 // `through`: the snapshot as committed at that Ledger sequence (current deletions still apply).
 const versionAt=id=>{if(through===undefined)return headVersion(s,id);const list=s.recordVersions.get(id)??[];for(let i=list.length-1;i>=0;i--)if((s.records.get(refKey({id,version:list[i]}))?.commitSequence??0)<=through)return list[i];return 0;};
 const head=key=>{const gen=key==='meta'?0:semanticGen(s,subject,scopeId,key,epoch),id=semanticId(subject,scopeId,key,{epoch,gen}),version=versionAt(id),rec=version?s.records.get(refKey({id,version})):null;versions.set(key,version);gens.set(key,gen);return {id,version,rec,gen,deleted:false};};
 const out={epoch,versions,gens,turnMap:new Map(),dead:new Set(),state:null,evoCounts:new Map(),frontier:null,W:null,V:null,heads:new Map(),reform:[],reformEvo:[],evoItems:new Map(),quoteEvidence:new Map(),revisionCommits:new Map()};
 const meta=head('meta');out.heads.set('meta',meta);
 if(!meta.version)return out;
 const readable=rec=>!!rec&&store.canReadRecord(rec,execution,scope);
 if(!readable(meta.rec))throw new Error('semantic ledger meta not readable');
 const ma=semanticAttributes(meta.rec);if(ma.schema!==SEMANTIC_RECORD_SCHEMA)throw Error('unsupported semantic ledger record schema; rebuild development data');const W=ma.size.window,V=ma.size.wave;Object.assign(out,{W,V,frontier:ma.frontier??null,timeZone:typeof ma.timeZone==='string'?ma.timeZone:null,windows:ma.windows,pendingPasses:Number.isInteger(ma.pendingPasses)&&ma.pendingPasses>0?ma.pendingPasses:0,
  windowFailures:ma.windowFailures&&typeof ma.windowFailures==='object'&&!Array.isArray(ma.windowFailures)?structuredClone(ma.windowFailures):{}});
 // F3-AA3: a record that failed persistence twice in a pass is not written; its failure state lives in meta.windowFailures
 // (tries, detFails, nextPass, lastReason). Readers see it failed/abandoned; it is re-formed only when its backoff is due
 // (the next counted pass is ma.state.pass + 1) or on retryFailed, never on every pass.
 const passNow=(Number.isSafeInteger(ma.state?.pass)?ma.state.pass:0)+1;
 const failureOf=key=>{const f=out.windowFailures[key];return f&&typeof f==='object'?f:null;};
 const dueFailure=f=>retryFailed||(!f.abandoned&&(f.nextPass??0)<=passNow);
 const failedCoverage=(f,extra)=>({status:f.abandoned&&!retryFailed?'abandoned':'failed',failure:'exception',reason:String(f.lastReason??'').slice(0,160),tries:f.tries??0,detFails:f.detFails??0,...(f.abandoned?{}:{nextPass:f.nextPass??0}),accepted:0,rejected:0,dropped:0,reanchored:0,...extra});
 const fields=new Map(),coverage=[],uncovered=[],evolved=[];
 const collect=(rec,origin)=>{
  const a=semanticAttributes(rec),fragment=decodedFragment(store,rec,fragments,metrics);
  if(origin.win!==undefined)for(const [n,tx] of fragment.turns){if(!tx){out.dead.add(n);continue;}out.turnMap.set(n,tx);}
  for(const [F,list] of fragment.items){if(!fields.has(F))fields.set(F,[]);for(const {decoded,quoteSpan:q} of list){fields.get(F).push({...decoded,origin,F});
    // Preserve exact quotation identity independently of the engine's turn-based state.
    if(!decoded.lost&&q){const x=decoded.item,ref=rec.sourceRefs[q.sourceIndex],key=typeof x.id==='string'?x.id:aliasEvidenceKey(x);if(key){if(typeof x.id==='string')out.revisionCommits.set(x.id,rec.commitSequence);const e={quote:x.quote,quoteTurn:x.quoteTurn,ref:{...ref,scopeId,role:q.role,span:[q.start,q.end],spanUnit:'utf16'}};if(typeof x.id==='string'||!out.quoteEvidence.has(key))out.quoteEvidence.set(key,e);else if(JSON.stringify(out.quoteEvidence.get(key))!==JSON.stringify(e))out.quoteEvidence.set(key,null);}}
   }}
  return a;
 };
 for(let k=0;k<ma.windows;k++){
  const h=head(`win:${k}`);out.heads.set(`win:${k}`,h);
  if(!h.version){
   const f=failureOf(`win:${k}`);
   coverage.push([k,f?failedCoverage(f,{firstTurn:W*k+1,lastTurn:W*k+W,attempts:0}):{status:'deleted',accepted:0,rejected:0,dropped:0,reanchored:0,firstTurn:W*k+1,lastTurn:W*k+W,attempts:0}]);
   for(let n=W*k+1;n<=W*k+W;n++)out.dead.add(n);
   if(!f||dueFailure(f))out.reform.push(k); // a deleted (or never-written, F3-AA3) window is re-formed; a failed one when due
  }
  else{if(!readable(h.rec))throw new Error('semantic ledger window not readable');const a=collect(h.rec,{win:k});coverage.push([k,structuredClone(a.coverage)]);uncovered.push(...a.uncovered);}
  const w=Math.floor(k/V);
  if(((k+1)%V===0||k===ma.windows-1)&&w<ma.waves){
   const e=head(`evo:${w}`);out.heads.set(`evo:${w}`,e);
   if(!e.version||(semanticAttributes(e.rec).evolved.provisionalEnd??((w+1)*V-1))!==k){const f=failureOf(`evo:${w}`);evolved.push([w,f?{status:f.abandoned&&!retryFailed?'abandoned':'failed',reason:String(f.lastReason??'').slice(0,160),tries:f.tries??0,links:0,aliases:0,attempts:0}:{status:'deleted',links:0,aliases:0,attempts:0}]);if((k+1)%V!==0)evolved.at(-1)[1].provisionalEnd=k;if(!f||dueFailure(f))out.reformEvo.push(w);}
   else{if(!readable(e.rec))throw new Error('semantic ledger evolution not readable');const a=collect(e.rec,{evo:w});evolved.push([w,structuredClone(a.evolved)]);}
  }
 }
 // Deletion: an item whose quote no longer verifies or that cites a dead turn is dropped; dependants follow
 // (fixpoint). A reference to an item that is gone (e.g. its record was deleted outright) counts as dropped.
 const all=[...fields.values()].flat();
 retarget(all.filter(e=>!e.lost).map(e=>e.item),(fields.get('objects')??[]).filter(e=>!e.lost&&!itemTurnsOf(e.item).some(n=>out.dead.has(n))).map(e=>e.item),undefined,null,o=>evidenceAnchor(out.quoteEvidence.get(o.id)?.ref));
 const known=new Set(all.map(e=>e.item.id).filter(x=>typeof x==='string'));
 // F2-AF5: while a deleted window awaits re-formation, a reference that records its target's identity is only temporarily
 // missing: the item is kept (views ignore a dangling reference) and re-targeted once the window is re-formed.
 // F3-AA5: also while a re-formation that failed is retried (meta pendingPasses, bounded by PENDING_REF_PASSES).
 const pendingRef=(e,id)=>(out.reform.length>0||out.pendingPasses>0)&&!!e.item.refKeys?.[id];
 const gone=new Set();
 for(const e of all)if(e.lost||itemTurnsOf(e.item).some(n=>out.dead.has(n))){e.lost=true;if(typeof e.item.id==='string')gone.add(e.item.id);}
 // A monotone deletion closure is a worklist, not repeated full graph scans.
 const dependents=new Map(),work=[...gone];
 const lose=e=>{if(e.lost)return;e.lost=true;const id=e.item.id;if(typeof id==='string'&&!gone.has(id)){gone.add(id);work.push(id);}};
 for(const e of all)if(!e.lost)for(const id of refsOf(e.F,e.item)){if(!known.has(id)&&!pendingRef(e,id)){lose(e);break;}if(!dependents.has(id))dependents.set(id,[]);dependents.get(id).push(e);}
 for(let i=0;i<work.length;i++)for(const e of dependents.get(work[i])??[])lose(e);
 // A resolved binding is a soft pointer; loss of its target must not erase the
 // independent observation. The authoritative relation row is pruned separately.
 for(const e of all)if(e.F==='objects'&&!e.lost&&e.item.bound!=null&&(gone.has(e.item.bound)||!known.has(e.item.bound)&&!pendingRef(e,e.item.bound))){if(e.item.refKeys)delete e.item.refKeys[e.item.bound];e.item.bound=null;}
 for(const [,c] of coverage){const ex=c.rejections?.examples;if(Array.isArray(ex)&&ex.some(x=>(x.turns??[]).some(n=>out.dead.has(n))))c.rejections.examples=ex.filter(x=>!(x.turns??[]).some(n=>out.dead.has(n)));}
 // F1-A8: a dead turn of a live window is absent (prefix visibility skips it, so the window stays visible).
 for(const [k,c] of coverage){if(c.status==='deleted'||(c.status!=='committed'&&!out.heads.get(`win:${k}`)?.version))continue;const dead=[];for(let n=W*k+1;n<=W*k+W;n++)if(out.dead.has(n))dead.push(n);if(dead.length)c.absent=[...new Set([...(c.absent??[]),...dead])].sort((a,b)=>a-b);}
 const state={...structuredClone(ma.state)};
 for(const F of SL_BASE)state[F]=[];
 out.refKeys=new Map();
 for(const list of fields.values())for(const e of list)if(e.item.refKeys){if(!e.lost&&typeof e.item.id==='string')out.refKeys.set(e.item.id,{...e.item.refKeys});const {refKeys:_,...rest}=e.item;e.item=rest;}
 for(const [F,list] of fields){state[F]=list.filter(e=>!e.lost).map(e=>e.item);for(const e of list)if(!e.lost&&e.origin.evo!==undefined){const c=out.evoCounts.get(e.origin.evo)??{};c[F]=(c[F]??0)+1;out.evoCounts.set(e.origin.evo,c);if(typeof e.item.id==='string'||e.item){const ids=out.evoItems.get(e.origin.evo)??new Set();ids.add(e.item);out.evoItems.set(e.origin.evo,ids);}}}
 Object.assign(state,{coverage,uncovered,evolved});
 out.state=state;return out;
}
/** F1-A8: re-number the remaining sources of deleted windows (semantic_forget) so they are re-formed on the next pass.
 *  Bounds come from the nearest live neighbour windows (their first/last source keys) or the formation frontier. A block
 *  that cannot be bounded or no longer fits its windows keeps its 'deleted' coverage. Returns the windows to re-form. */
function reconstructDeleted(store,execution,now,loaded,through){
 if(!loaded.reform.length)return [];
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId,W=loaded.W,{rows}=sourceSnapshot(store,execution,now,through);
 const keyOf=ref=>{const src=tieredSource(store.state,subject,scopeId,ref);return src?{ms:Date.parse(src.time),id:tieredTurnId(ref)}:null;};
 const cmp=(a,b)=>a.ms-b.ms||a.id-b.id;
 const refsOfWindow=k=>{const out=[];for(let n=W*k+1;n<=W*k+W;n++){const t=loaded.turnMap.get(n);if(t)out.push(...(t.user?[t.user]:[]),...t.assistants);}return out.map(keyOf).filter(Boolean).sort(cmp);};
 const live=k=>loaded.heads.get(`win:${k}`)?.version>0;
 const reformed=[];
 const blocks=[];for(const k of [...loaded.reform].sort((a,b)=>a-b)){const last=blocks.at(-1);if(last&&last.at(-1)===k-1)last.push(k);else blocks.push([k]);}
 for(const block of blocks){
  const k0=block[0],k1=block.at(-1);
  let lower=null;for(let j=k0-1;j>=0&&!lower;j--)if(live(j)){const ks=refsOfWindow(j);lower=ks.at(-1)??null;if(!lower)break;}
  if(k0>0&&!lower&&[...Array(k0).keys()].some(live))continue;
  let upper=null,inclusive=false;for(let j=k1+1;j<loaded.windows&&!upper;j++)if(live(j)){upper=refsOfWindow(j)[0]??null;break;}
  if(!upper){if(!loaded.frontier)continue;upper=loaded.frontier;inclusive=true;}
  const groups=[];let cur=null;
  for(const r of rows){
   const key={ms:Date.parse(r.time),id:r.turn};
   if(lower&&cmp(key,lower)<=0)continue;
   if(inclusive?cmp(key,upper)>0:cmp(key,upper)>=0)continue;
   const role=tieredSource(store.state,subject,scopeId,r.source)?.role,row={ref:r.source,text:role==='user'?r.user:r.assistant,time:r.time};
   if(role==='user'){cur={user:row,assistants:[]};groups.push(cur);}else{if(!cur){cur={user:null,assistants:[]};groups.push(cur);}cur.assistants.push(row);}
  }
  if(groups.length>block.length*W)continue; // back-filled sources no longer fit: keep the barrier
  groups.forEach((g,i)=>{const n=W*k0+1+i;loaded.turnMap.set(n,{time:(g.user??g.assistants[0]).time,user:g.user?.ref??null,assistants:g.assistants.map(r=>r.ref),userText:g.user?.text??'',assistantText:g.assistants.map(r=>r.text).join('\n')});loaded.dead.delete(n);});
  for(let n=W*k0+1+groups.length;n<=W*k1+W;n++)loaded.dead.add(n);
  reformed.push(...block);
 }
 return reformed;
}
/** F3-AA5: passes a dangling (pending re-target) reference is retained while its window's re-formation is deferred. */
export const PENDING_REF_PASSES=5;
const SEM_ERR=(msg,tag)=>Object.assign(new Error(msg),tag);
/** F2-AF5 / F3-AA2 / F4-AB4: identity of an object across a re-formation. The base is kind, quote turn, quote hash and
 *  the structured fields that tell two objects of one quote apart (role, from, to, amount: "阿梅和小周各找我借了三百块"
 *  gives two M objects with the same quote). Free text the model rewrites on a re-formation (item, text, subject, …) is
 *  NOT part of it. Objects with an equal base are numbered in order, and the key records how many objects shared the
 *  quote: `v3|base#i/n|qQ`. */
// A persistent identity uses a source-version span, never its transient turn ordinal.
// Synthetic engine tests may supply an explicit synthetic anchor; production always supplies an exact source anchor.
const identityParts=(o,anchor)=>{const a=anchor(o);return a&&[o.kind,a,quoteHash(o.quote)];};
const identityBase=(o,anchor)=>{const q=identityParts(o,anchor);return q&&JSON.stringify([...q,...['role','from','to','amount'].map(f=>o[f]??null)]);};
const quoteIdentity=(o,anchor)=>{const q=identityParts(o,anchor);return q&&JSON.stringify(q);};
const syntheticAnchor=o=>['synthetic',o.quoteTurn];
const evidenceAnchor=q=>q&&[q.scopeId??null,q.sourceId,q.sourceVersion,q.role,...q.span];
function sourceAnchorOf(o,turns,resolveSource,scopeId){
 const t=turns.get(o.quoteTurn);if(!t||typeof o.quote!=='string')return null;
 const refs=[...(t.user?[t.user]:[]),...t.assistants],map=new Map([[o.quoteTurn,{user:t.user?0:null,assistant:t.assistants.map((_,i)=>i+(t.user?1:0))}]]);
 try{const q=encodeItem(o,map,refs,resolveSource).quoteSpan;return evidenceAnchor({...refs[q.sourceIndex],scopeId,role:q.role,span:[q.start,q.end]});}catch{return null;}
}
export function objectIdentities(objects,anchor=syntheticAnchor){
 const groups=new Map(),perQuote=new Map(),anchors=new Map();const resolve=anchor;anchor=o=>{if(!anchors.has(o))anchors.set(o,resolve(o));return anchors.get(o);};
 for(const o of objects)if(typeof o.quote==='string'){const b=identityBase(o,anchor),q=quoteIdentity(o,anchor);if(!b)continue;if(!groups.has(b))groups.set(b,[]);groups.get(b).push(o);perQuote.set(q,(perQuote.get(q)??0)+1);}
 const out=new Map();for(const [b,list] of groups)list.forEach((o,i)=>out.set(o.id,`v4|${b}#${i+1}/${list.length}|q${perQuote.get(quoteIdentity(o,anchor))}`));
 return out;
}
function parseIdentity(key){const m=typeof key==='string'&&/^v4\|(.*)#(\d+)\/(\d+)\|q(\d+)$/su.exec(key);if(!m)return null;try{const parts=JSON.parse(m[1]),ordinal=Number(m[2]),count=Number(m[3]),quoteCount=Number(m[4]);if(!Array.isArray(parts)||parts.length!==7||![ordinal,count,quoteCount].every(n=>Number.isSafeInteger(n)&&n>0)||ordinal>count||count>quoteCount)return null;return {base:m[1],quote:JSON.stringify(parts.slice(0,3)),count,quoteCount};}catch{return null;}}
function identityResolver(objects,anchor){
 const byBase=new Map(),byQuote=new Map(),push=(m,k,id)=>{if(k===null)return;if(!m.has(k))m.set(k,[]);m.get(k).push(id);};
 for(const o of objects)if(typeof o.quote==='string'){push(byBase,identityBase(o,anchor),o.id);push(byQuote,quoteIdentity(o,anchor),o.id);}
 return key=>{const k=parseIdentity(key);if(!k)return null;const c=byBase.get(k.base);if(c?.length)return c.length===1&&k.count===1?c[0]:null;const q=byQuote.get(k.quote);return k.quoteCount===1&&q?.length===1?q[0]:null;};
}
// Ambiguous same-source objects have no asserted permanent identity. Revision roots
// use this anchor; explicit successor records keep their own revision anchor.
export function stableObjectIdentity(key){const k=parseIdentity(key);return k&&k.count===1?'knowledge:'+hash(k.quoteCount===1?k.quote:k.base):null;}
/** A reference to an object of ANOTHER window records that object's identity (`refKeys`), so when that window is re-formed
 *  (semantic_forget) the reference is re-targeted to the re-formed object instead of being dropped. */
function withRefKeys(F,x,keyOfId,side){
 const prior=side?.get(x.id)??{},out={};
 for(const id of [...refsOf(F,x),...(F==='objects'&&typeof x.bound==='string'?[x.bound]:[])]){const k=keyOfId.get(id);if(k&&k.window!==x.window)out[id]=k.key;else if(!k&&prior[id])out[id]=prior[id];}
 return Object.keys(out).length?{...x,refKeys:out}:x;
}
/** Re-target references whose object is gone but whose recorded identity matches a current object (a re-formed window).
 *  `keysOf(x)` gives the item's recorded identities (persisted refKeys, or the loader's side map). */
export function retarget(items,objects,keysOf=x=>x.refKeys,unresolved=null,anchor=syntheticAnchor){
 const resolve=identityResolver(objects,anchor),currentKeys=objectIdentities(objects,anchor);let n=0;
 for(const x of items){
  const keys=keysOf(x);if(!keys)continue;
  // The production IDs identify the collection; synthetic engine fixtures may use
  // nonstandard IDs. Only object-target fields are eligible for re-targeting.
  const field=/^o[1-9]\d*$/.test(x.id)?'objects':/^s[1-9]\d*$/.test(x.id)?'states':'links';
  // Resolve every field from the same immutable input. Moving a refKey after
  // the first field used to leave a second field referencing the old ID.
  const original={...keys},moves=new Map();
  for(const [f,kind] of semanticReferenceFields[field]){if(kind!=='objects')continue;
   const v=x[f],key=original[v];if(typeof v!=='string'||!key||currentKeys.get(v)===key)continue;
   const nv=resolve(key);
   if(nv===null){unresolved?.push({id:x.id??null,field:f,ref:v});if(currentKeys.has(v)){const missing='unresolved:'+hash(key);moves.set(v,{to:missing,key});x[f]=missing;}continue;} // ambiguous or missing: pending, never choose a first match
   if(nv===v)continue;moves.set(v,{to:nv,key:currentKeys.get(nv)??key});x[f]=nv;n++;
  }
  for(const v of moves.keys())delete keys[v];for(const {to,key} of moves.values())keys[to]=key;
 }
 return n;
}
/** Engine state -> desired records (attributes + sourceRefs per key). Persistence exceptions are tagged with the window
 *  (semanticWindow), wave (semanticWave) or turn (semanticTurn) they belong to (F1-A2 circuit breaker). */
// [V6 ARCH-NOTE] 内存认知状态 -> 计划持久化语义记录；不是百科输出。必须保持稳定引用、窗口/波次覆盖与重放一致。
function semanticDesired(S,{turns,dead,frontier,timeZone,resolveSource,scopeId,epoch=0,gens=new Map(),refKeys=null,pendingPasses=0,windowFailures=null}){
 const W=S.window,V=S.wave,fieldsOf=itemFields(S),size={window:W,wave:V},win=new Map(),evo=new Map();
 const objectIds=new Set(S.objects.map(o=>o.id));
 const idents=objectIdentities(S.objects,o=>sourceAnchorOf(o,turns,resolveSource,scopeId)),keyOfId=new Map(S.objects.filter(o=>idents.has(o.id)).map(o=>[o.id,{window:o.window,key:idents.get(o.id)}]));
 for(const [k,c] of S.coverage)win.set(k,{coverage:c,uncovered:[],items:{}});
 for(const [w,e] of S.evolved)evo.set(w,{evolved:e,items:{}});
 for(const n of S.uncovered){const k=Math.floor((n-1)/W);if(!win.has(k))throw SEM_ERR('uncovered turn outside a formed window',{semanticTurn:n});win.get(k).uncovered.push(n);}
 for(const F of fieldsOf){
  const byWin=new Map();
  for(const x of S[F]){if(!win.has(x.window))throw SEM_ERR('semantic item outside a formed window',{semanticWindow:x.window});if(!byWin.has(x.window))byWin.set(x.window,[]);byWin.get(x.window).push(x);}
  for(const [k,list] of byWin){
   const w=Math.floor(k/V);
   // F2-AF3: an evolution product carries via:'evolution'; it goes to its wave's evo record whatever its position (a
   // retried last window of the wave appends formation items after it).
   const evoItems=list.filter(x=>x.via==='evolution'),formItems=list.filter(x=>x.via!=='evolution');
   if(evoItems.length){if(!(evo.has(w)&&k===(evo.get(w).evolved.provisionalEnd??((w+1)*V-1))))throw SEM_ERR('evolution item outside an evolved wave',{semanticWindow:k});evo.get(w).items[F]=evoItems;}
   if(formItems.length)win.get(k).items[F]=formItems;
  }
 }
 const transaction=(nums,items,tag)=>{
  const refs=[],map=[];
  for(const n of nums){const t=turns.get(n);if(!t||dead.has(n)){map.push({turn:n,dead:true});continue;}
   const entry={turn:n,user:null,assistant:[]};if(t.user){entry.user=refs.length;refs.push(t.user);}for(const r of t.assistants){entry.assistant.push(refs.length);refs.push(r);}map.push(entry);}
  const enc={},turnMap=new Map(map.map(t=>[t.turn,t]));
  try{for(const [F,list] of Object.entries(items))enc[F]=list.map(x=>{const row=F==='objects'&&x.bound!=null&&!objectIds.has(x.bound)&&!(pendingPasses&&refKeys?.get(x.id)?.[x.bound])?{...x,bound:null}:x;return encodeItem(withRefKeys(F,row,keyOfId,refKeys),turnMap,refs,resolveSource);});}catch(error){throw SEM_ERR(error.message,tag);}
  return {refs,map,items:enc};
 };
 const ids=(key,gen)=>({...(epoch?{epoch}:{}),...(gen?{gen}:{})});
 const desired=new Map();
 for(const [k,r] of win){const nums=[];for(let n=W*k+1;n<=W*k+W;n++)nums.push(n);const t=transaction(nums,r.items,{semanticWindow:k});desired.set(`win:${k}`,{attributes:{schema:SEMANTIC_RECORD_SCHEMA,key:`win:${k}`,granularity:'win',index:k,...ids(`win:${k}`,gens.get(`win:${k}`)??0),size,turns:t.map,coverage:r.coverage,uncovered:r.uncovered,items:t.items},refs:t.refs});}
 for(const [w,r] of evo){
  const nums=[...new Set(Object.values(r.items).flat().flatMap(itemTurnsOf))].sort((a,b)=>a-b);
  if(nums.some(n=>!turns.has(n)||dead.has(n)))throw SEM_ERR('evolution item cites an unavailable turn',{semanticWave:w});
  const t=transaction(nums,r.items,{semanticWave:w});desired.set(`evo:${w}`,{attributes:{schema:SEMANTIC_RECORD_SCHEMA,key:`evo:${w}`,granularity:'evo',index:w,...ids(`evo:${w}`,gens.get(`evo:${w}`)??0),size,turns:t.map,evolved:r.evolved,items:t.items},refs:t.refs});
 }
 const metaState={};for(const [k,v] of Object.entries(S))if(!fieldsOf.includes(k)&&!['coverage','uncovered','evolved'].includes(k))metaState[k]=v;
 desired.set('meta',{attributes:{schema:SEMANTIC_RECORD_SCHEMA,key:'meta',granularity:'meta',...ids('meta',0),size,state:metaState,windows:Math.max(-1,...S.coverage.map(([k])=>k))+1,waves:Math.max(-1,...S.evolved.map(([w])=>w))+1,frontier,timeZone,...(pendingPasses?{pendingPasses}:{}),...(windowFailures&&Object.keys(windowFailures).length?{windowFailures}:{})},refs:[]});
 return desired;
}
/** F1-A2: drop every item of window k (and everything depending on it) from an exported state and record the window as
 *  failed by a deterministic persistence exception; a second deterministic failure (or maxFormationAttempts) abandons it. */
function failWindowInState(S,k,reason,{maxAttempts=5}={}){
 const W=S.window,V=S.wave,fieldsOf=itemFields(S),gone=new Set();
 for(const F of fieldsOf)for(const x of S[F])if(x.window===k&&typeof x.id==='string')gone.add(x.id);
 for(const F of fieldsOf)S[F]=S[F].filter(x=>x.window!==k);
 for(let changed=true;changed;){changed=false;for(const F of fieldsOf){const before=S[F].length;S[F]=S[F].filter(x=>{if(refsOf(F,x).some(id=>gone.has(id))){if(typeof x.id==='string')gone.add(x.id);return false;}return true;});if(S[F].length!==before)changed=true;}}
 const i=S.coverage.findIndex(([j])=>j===k);
 if(i>=0){
  const prev=S.coverage[i][1],tries=(prev.tries??0)+1,detFails=(prev.detFails??0)+1,abandoned=tries>=maxAttempts||detFails>=2,pass=S.pass??0;
  S.coverage[i]=[k,{...prev,status:abandoned?'abandoned':'failed',failure:'exception',reason:String(reason).slice(0,160),tries,detFails,failedPass:pass,accepted:0,rejected:0,...(abandoned?{nextPass:undefined}:{nextPass:pass+2**(tries-1)})}];
  if(abandoned)delete S.coverage[i][1].nextPass;
  const absent=new Set(prev.absent??[]);S.uncovered=[...new Set([...S.uncovered.filter(n=>Math.floor((n-1)/W)!==k),...Array.from({length:W},(_,j)=>W*k+1+j).filter(n=>!absent.has(n))])].sort((a,b)=>a-b);
 }
 return S;
}
function failWaveInState(S,w,reason){
 const V=S.wave,last=S.evolved.find(([j])=>j===w)?.[1]?.provisionalEnd??(V*w+V-1),fieldsOf=itemFields(S),gone=new Set();
 for(const F of fieldsOf){for(const x of S[F])if(x.window===last&&x.via==='evolution'&&typeof x.id==='string')gone.add(x.id);S[F]=S[F].filter(x=>!(x.window===last&&x.via==='evolution'));}
 for(let changed=true;changed;){changed=false;for(const F of fieldsOf){const before=S[F].length;S[F]=S[F].filter(x=>{if(refsOf(F,x).some(id=>gone.has(id))){if(typeof x.id==='string')gone.add(x.id);return false;}return true;});if(S[F].length!==before)changed=true;}}
 const i=S.evolved.findIndex(([j])=>j===w);if(i>=0)S.evolved[i]=[w,{...S.evolved[i][1],status:'failed',reason:String(reason).slice(0,160),links:0,aliases:0,states:0}];
 return S;
}
/** F2-AF5: a source deleted while the pass ran: its turn becomes dead and every item citing it (and its dependants) is
 *  dropped from the exported state before persistence. */
function scrubUnreadable(store,execution,S,turns,dead){
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId,readable=ref=>!!tieredSource(store.state,subject,scopeId,ref);
 const newlyDead=[];for(const [n,t] of turns)if(!dead.has(n)&&[...(t.user?[t.user]:[]),...t.assistants].some(r=>!readable(r))){dead.add(n);newlyDead.push(n);}
 if(!newlyDead.length)return 0;
 const fieldsOf=itemFields(S),gone=new Set();
 for(const F of fieldsOf)S[F]=S[F].filter(x=>{if(itemTurnsOf(x).some(n=>dead.has(n))){if(typeof x.id==='string')gone.add(x.id);return false;}return true;});
 for(let changed=true;changed;){changed=false;for(const F of fieldsOf){const before=S[F].length;S[F]=S[F].filter(x=>{if(refsOf(F,x).some(id=>gone.has(id))){if(typeof x.id==='string')gone.add(x.id);return false;}return true;});if(S[F].length!==before)changed=true;}}
 for(const [k,c] of S.coverage){const W=S.window,mine=newlyDead.filter(n=>Math.floor((n-1)/W)===k);if(mine.length)c.absent=[...new Set([...(c.absent??[]),...mine])].sort((a,b)=>a-b);}
 return newlyDead.length;
}
async function pool(items,limit,fn){const out=new Array(items.length);let i=0;await Promise.all(Array.from({length:Math.max(1,Math.min(limit||1,items.length))},async()=>{while(i<items.length){const j=i++;out[j]=await fn(items[j]);}}));return out;}
/** Unformed turns after the frontier (closed turns only), numbered from `first`. */
function freshTurns(store,execution,now,frontier,first,through){
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId,{rows}=sourceSnapshot(store,execution,now,through);
 const after=r=>!frontier||Date.parse(r.time)>frontier.ms||(Date.parse(r.time)===frontier.ms&&r.turn>frontier.id);
 const groups=[];let cur=null;
 for(const r of rows){if(!after(r))continue;const role=tieredSource(store.state,subject,scopeId,r.source)?.role;const row={ref:r.source,text:role==='user'?r.user:r.assistant,time:r.time,key:{ms:Date.parse(r.time),id:r.turn}};
  if(role==='user'){cur={user:row,assistants:[]};groups.push(cur);}else{if(!cur){cur={user:null,assistants:[]};groups.push(cur);}cur.assistants.push(row);}}
 groups.pop(); // the newest turn stays open until a later user source closes it
 return new Map(groups.map((g,i)=>[first+i,{time:(g.user??g.assistants[0]).time,user:g.user?.ref??null,assistants:g.assistants.map(r=>r.ref),userText:g.user?.text??'',assistantText:g.assistants.map(r=>r.text).join('\n'),last:(g.assistants.at(-1)??g.user).key}]));
}
// Frozen formation work is counted by actual semantic record identity. Empty
// windows are processed units; partial coverage is distinct from full success.
// A newly arriving source belongs to a subsequent capture generation.
export function planNativeFormation({store,execution,opts,now,throughSequence,retryFailed=false}){
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId,loaded=loadSemantic(store,execution,{retryFailed});
 if(loaded.state&&(loaded.W!==opts.window||loaded.V!==opts.wave))return null;
 const W=opts.window,fresh=freshTurns(store,execution,now,loaded.frontier,W*(loaded.windows??0)+1,throughSequence);
 const indices=new Set([...Array(Math.floor(fresh.size/W)).keys()].map(i=>(loaded.windows??0)+i));
 for(const [k,c] of loaded.state?.coverage??[])if(c.status==='failed'||retryFailed&&c.status==='abandoned')indices.add(k);
 for(const k of reconstructDeleted(store,execution,now,loaded,throughSequence))indices.add(k);
 return [...indices].sort((a,b)=>a-b).map(k=>{const key=`win:${k}`,gen=semanticGen(store.state,subject,scopeId,key,loaded.epoch),id=semanticId(subject,scopeId,key,{epoch:loaded.epoch,gen}),refs=[];
  for(let n=W*k+1;n<=W*(k+1);n++){const t=fresh.get(n)??loaded.turnMap.get(n);if(t)refs.push(...(t.user?[t.user]:[]),...t.assistants);}
  return {id,window:k,epoch:loaded.epoch,gen,sourceRefs:refs.map(r=>structuredClone(r))};
 });
}
export function formationUnitStatus(store,execution,unit){
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId,key=`win:${unit.window}`;
 if(semanticEpoch(store.state,subject,scopeId)!==unit.epoch||semanticGen(store.state,subject,scopeId,key,unit.epoch)!==unit.gen)return 'superseded';
 const rec=store.state.records.get(refKey({id:unit.id,version:headVersion(store.state,unit.id)})),a=semanticAttributes(rec);
 if(!a||!store.canReadRecord(rec,execution,execution.authorizedScope))return 'pending';
 if(!['committed','empty','partial'].includes(a.coverage?.status))return 'pending';
 const actual=new Set((rec.sourceRefs??[]).map(sourceIdentity));
 // A partially deleted/reclassified input cannot masquerade as full coverage.
 if(unit.sourceRefs.some(r=>!actual.has(sourceIdentity(r))||!tieredSource(store.state,subject,scopeId,r)))return 'partial';
 return a.coverage.status==='partial'?'partial':'completed';
}
// Queue generations freeze both formation windows and the wave-level outputs
// that those windows can make ready. Gap-fill is persisted in the meta record.
// No model estimate of the number of calls is used as the work denominator.
export function planNativeCognition({store,execution,opts,features,now,throughSequence,retryFailed=false}){
 const subject=execution.subjectId,scope=execution.authorizedScope.memoryScopeId,loaded=loadSemantic(store,execution,{retryFailed});
 const formation=planNativeFormation({store,execution,opts,now,throughSequence,retryFailed});if(formation===null)return null;
 const units=formation.map(u=>({...u,unitType:'formation'})),V=opts.wave;
 const coverage=new Map(loaded.state?.coverage??[]),planned=new Set(formation.map(u=>u.window));
 let prefix=0;while(coverage.has(prefix)||planned.has(prefix))prefix++;
 const existing=new Map(loaded.state?.evolved??[]),gaps=new Map(loaded.state?.gapFill??[]),rerun=new Set(loaded.reformEvo??[]);
 for(const u of formation){const w=Math.floor(u.window/V);if((u.window+1)%V===0||existing.get(w)?.provisionalEnd!==undefined)rerun.add(w);}
 if(retryFailed){const bad=[...existing,...gaps].filter(([,c])=>['failed','abandoned'].includes(c.status)).map(([w])=>w);if(bad.length)for(const w of existing.keys())if(w>=Math.min(...bad))rerun.add(w);}
 const add=(w,end,type)=>{const key=`evo:${w}`,gen=semanticGen(store.state,subject,scope,key,loaded.epoch);units.push({id:hash(stable([subject,scope,loaded.epoch,gen,w,end,type])),unitType:type,wave:w,end,epoch:loaded.epoch,gen});};
 for(let w=0;w<Math.ceil(prefix/V);w++){
  const end=Math.min(prefix,(w+1)*V)-1,full=end===(w+1)*V-1;
  if(!full&&!(features?.['knowledge.tailEvolution']===true&&features?.['knowledge.evolution']!==false))continue;
  if(!full&&Array.from({length:end-w*V+1},(_,n)=>n+w*V).some(k=>!planned.has(k)&&!['committed','empty','partial'].includes(coverage.get(k)?.status)))continue;
  const e=existing.get(w),expected=full?undefined:end,replace=rerun.has(w)||!e||e.provisionalEnd!==expected;
  if(replace)add(w,end,'evolution');
  if(features?.['knowledge.gapFill']===true&&features?.['knowledge.evolution']!==false&&(replace||!gaps.has(w)))add(w,end,'gap_fill');
 }
 return units;
}
export function observeNativeCognition(store,execution,units){
 const subject=execution.subjectId,scope=execution.authorizedScope.memoryScopeId,loaded=loadSemantic(store,execution),evolved=new Map(loaded.state?.evolved??[]),gaps=new Map(loaded.state?.gapFill??[]),result=new Map();
 for(const u of units){if(u.unitType==='formation'){result.set(u.id,formationUnitStatus(store,execution,u));continue;}
  if(loaded.epoch!==u.epoch||semanticGen(store.state,subject,scope,`evo:${u.wave}`,u.epoch)!==u.gen){result.set(u.id,'superseded');continue;}
  const e=evolved.get(u.wave),actualEnd=e?.provisionalEnd??((u.wave+1)*(loaded.V??0)-1);if(!e||actualEnd<u.end){result.set(u.id,'pending');continue;}
  if(actualEnd>u.end){result.set(u.id,'superseded');continue;}
  const c=u.unitType==='gap_fill'?gaps.get(u.wave):e;result.set(u.id,!c||['failed','abandoned'].includes(c.status)?'pending':c.status==='partial'?'partial':'completed');
 }return result;
}
const needsReform=error=>/unsupported semantic ledger state schema/u.test(String(error?.message??''));
/** One formation pass: load (and scrub) the persisted ledger, form ready windows/evolution OUTSIDE any lock,
 *  then ONE atomic Ledger apply with CAS on every touched record (and on meta).
 *  F1-A1/A2: failed windows are committed as failed (retryable with backoff, abandoned after N tries); an auth failure
 *  blocks the pass without marking windows; a deterministic persistence exception fails only its own window (the
 *  rest of the pass commits). Status: completed only when no window is failed or abandoned; else partial (with counts
 *  and reasons); blocked on auth failure; needs_reform for an old state schema. */
// F2-A3: `discover` (the product RetrievalWorkspace.discover, wired in F4), `features` (resolved registry: the discovery keys)
// and `temporal` (host per-turn dates) are passed through to the ledger; without them the pass is unchanged.
// [V6 ARCH-NOTE] 小 Dream/大 Dream 按冻结输入形成候选，检查点/失败记录和控制事件都要参与结算；模型输出不直接写权威文件。
export async function runNativeSemantic({store,execution,opts,callModel,authorize,now=new Date().toISOString(),retryFailed=false,injectPersistenceFault=null,discover=null,discoverFactory=null,features=null,temporal=null,throughSequence,deferOrganization=false}){
 const subject=execution.subjectId,scope=execution.authorizedScope,scopeId=scope.memoryScopeId,engine='ledger-native-semantic';
 if(!Number.isFinite(Date.parse(now)))throw new Error('invalid dreaming time');
 // F2-AF5: a source deletion while the pass runs (deletionEpoch++, and the purge's generation compaction) does not abort
 // it: deleted sources are scrubbed before persistence and the single apply is CAS-guarded. Any other policy change
 // (revocation, authorization, policy version) or a ledger that went backwards (restore) does.
 const policyOf=()=>{const {deletionEpoch:_,...rest}=store.policyFor(subject,scopeId)??{};return stable(rest);};
 const originalPolicy=policyOf(),originalGeneration=store.generation,originalSequence=store.state.sequence;
 const guard=async()=>{await authorize();if(store.generation<originalGeneration||store.state.sequence<originalSequence||originalPolicy!==policyOf())throw new Error('semantic scope changed');};
 await guard();
 const loaded=loadSemantic(store,execution,{retryFailed});
 if(throughSequence!==undefined){const visible=new Set(sourceSnapshot(store,execution,now,throughSequence).rows.map(t=>sourceIdentity(t.source))),current=new Set(sourceSnapshot(store,execution,new Date(8640000000000000).toISOString()).rows.map(t=>sourceIdentity(t.source)));if([...loaded.turnMap.values()].some(t=>[...(t.user?[t.user]:[]),...t.assistants].some(r=>current.has(sourceIdentity(r))&&!visible.has(sourceIdentity(r)))))return {status:'completed',settlement:'superseded',reason:'newer_semantic_inputs_already_processed'};}
 if(loaded.state&&(loaded.W!==opts.window||loaded.V!==opts.wave))return {status:'configuration_mismatch',reason:`formed with window ${loaded.W}/wave ${loaded.V}`,engine};
 // F1-A8: deleted windows with recoverable remaining turns are re-formed (fresh generation); evolution re-runs for their
 // wave when the window is the wave's last one (so evolution items stay after formation items) or its record was deleted.
 const reformed=loaded.state?reconstructDeleted(store,execution,now,loaded,throughSequence):[],rerunEvo=new Set(loaded.reformEvo);
 if(loaded.state){
  const S=loaded.state,V=loaded.V,rerun=rerunEvo;
  if(retryFailed){const broken=[...S.evolved,...(S.gapFill??[])].filter(([,c])=>['failed','abandoned'].includes(c.status)).map(([w])=>w);if(broken.length){const first=Math.min(...broken);for(const [w] of S.evolved)if(w>=first)rerun.add(w);}}
  for(const k of reformed){const w=Math.floor(k/V);if((k+1)%V===0||S.evolved.some(([j,e])=>j===w&&e.provisionalEnd!==undefined))rerun.add(w);}
  const drop=new Set(reformed);S.coverage=S.coverage.filter(([k])=>!drop.has(k));
  for(const w of rerun){const mine=loaded.evoItems.get(w)??new Set();for(const F of itemFields(S))S[F]=S[F].filter(x=>!mine.has(x));S.evolved=S.evolved.filter(([j])=>j!==w);if(Array.isArray(S.gapFill))S.gapFill=S.gapFill.filter(([j])=>j!==w);loaded.evoCounts.delete(w);} // F4-A: a re-run wave is gap-filled again
 }
 const ledger=new SemanticLedger(opts);
 if(loaded.state){try{ledger.importState(loaded.state);}catch(error){if(needsReform(error))return {status:'needs_reform',reason:error.message,engine};throw error;}}
 if(retryFailed)ledger.retryFailed();
 const W=ledger.opts.window,formed=ledger.coverage().size+reformed.length;
 const fresh=freshTurns(store,execution,now,loaded.frontier,W*(loaded.windows??0)+1,throughSequence),turns=new Map([...loaded.turnMap,...fresh]);
 const histTurns=[...turns].sort((a,b)=>a[0]-b[0]).map(([n,t])=>({turn:n,time:t.time,user:t.userText,assistant:t.assistantText}));
 // F3-A3: the product discovery (a RetrievalWorkspace over the visible captures) when the host gives a factory and a
 // discovery key is on; the ledger itself still gates each use by knowledge.formationDiscovery / evolutionDiscovery.
 const wantsDiscovery=features?.['knowledge.formationDiscovery']===true||features?.['knowledge.evolutionDiscovery']===true||features?.['knowledge.gapFill']===true;
 const discoverFn=discover??(wantsDiscovery&&typeof discoverFactory==='function'?discoverFactory({ledger,histTurns}):null);
 const diag=await ledger.sync({histTurns,histMs:histTurns.map(t=>Date.parse(t.time)),eligible:new Set(histTurns.map((_,i)=>i)),tag:'native-semantic',discover:discoverFn,features,temporal,
  callModel:async req=>{await guard();const r=await callModel(req);await guard();return r;},
  callModelBatch:async({requests,concurrency})=>{await guard();const out=await pool(requests,concurrency,async req=>{try{const r=await callModel(req);return typeof r==='string'?{ok:true,content:r}:{ok:true,...r};}catch(error){return {ok:false,error:String(error?.message??error)};}});await guard();return out;}});
 // F1-A1: an auth failure before anything was formed writes nothing at all (no window marked, no pass counted).
 if(diag.blocked&&!diag.windows&&!diag.evolutions)return {...diag,committedRecords:0,formedWindows:ledger.coverage().size,evolvedWaves:ledger.evolution().size,engine,status:'blocked',reason:diag.blocked.reason,failedWindows:[],abandonedWindows:[]};
 let S=ledger.exportState();
 // F2-AF5: references to a re-formed window's objects are re-targeted by recorded identity; sources deleted while the
 // pass ran are scrubbed (their turns dead, citing items and dependants dropped) so the pass still commits.
 // F3-AA2: an identity that names no current object, or several, is never resolved by picking one: it stays unresolved.
 const unresolvedRefs=[];
 retarget(itemFields(S).flatMap(F=>S[F]),S.objects,x=>loaded.refKeys?.get(x.id),unresolvedRefs,o=>sourceAnchorOf(o,turns,r=>tieredSource(store.state,subject,scopeId,r),scopeId));
 // once every deleted window is re-formed, a reference that could not be re-targeted is a real loss: drop it (and
 // dependants). F3-AA5: a pending reference is retained for at most PENDING_REF_PASSES passes (a re-formation deferred
 // again and again), then dropped the same way, with a diagnostic.
 const fieldsOf=itemFields(S),known=new Set(fieldsOf.flatMap(F=>S[F].map(x=>x.id)).filter(x=>typeof x==='string'));
 const dangling=fieldsOf.some(F=>S[F].some(x=>refsOf(F,x).some(id=>!known.has(id))));
 // re-formation is done when every awaited window (deleted ones, and failed ones while references are pending) is formed
 // or given up (abandoned / unreconstructable); a failed re-formation keeps its references pending until it is retried.
 const awaiting=new Set(loaded.reform);if(loaded.pendingPasses>0)for(const [k,c] of S.coverage)if(c.status==='failed')awaiting.add(k);
 const reformDone=[...awaiting].every(k=>{const c=S.coverage.find(([j])=>j===k)?.[1];return !!c&&c.status!=='failed';}),expired=dangling&&!reformDone&&loaded.pendingPasses+1>PENDING_REF_PASSES;
 let pendingPasses=0,droppedRefs=0;
 if(reformDone||expired){
  for(let changed=true;changed;){changed=false;for(const F of fieldsOf){const before=S[F].length;S[F]=S[F].filter(x=>{if(refsOf(F,x).some(id=>!known.has(id))){if(typeof x.id==='string')known.delete(x.id);droppedRefs++;return false;}return true;});if(S[F].length!==before)changed=true;}}
 }else if(dangling)pendingPasses=loaded.pendingPasses+1;
 scrubUnreadable(store,execution,S,turns,loaded.dead);
 const nowFormed=S.coverage.length,maxWin=Math.max(-1,...S.coverage.map(([k])=>k))+1,priorWindows=loaded.windows??0;
 const frontier=maxWin>priorWindows?fresh.get(W*maxWin)?.last??null:loaded.frontier;
 if(maxWin>priorWindows&&!frontier)throw new Error('semantic frontier missing');
 for(const [w] of S.evolved){const key=`evo:${w}`;if(!loaded.gens.has(key))loaded.gens.set(key,semanticGen(store.state,subject,scopeId,key,loaded.epoch));}
 const ctx={turns,dead:loaded.dead,frontier,scopeId,timeZone:ledger.opts.timeZone,resolveSource:ref=>tieredSource(store.state,execution.subjectId,execution.authorizedScope.memoryScopeId,ref),epoch:loaded.epoch,gens:loaded.gens,refKeys:loaded.refKeys,pendingPasses};
 // F1-A2: a deterministic exception at persistence (quote mismatch, partition mismatch, record validation) fails only
 // its own window/wave; the rest of the pass is committed. Bounded: each round removes one window or wave.
 const recordOf=(key,attributes,refs)=>{const gen=loaded.gens.get(key)??semanticGen(store.state,subject,scopeId,key,loaded.epoch),id=semanticId(subject,scopeId,key,{epoch:loaded.epoch,gen}),version=loaded.heads.get(key)?.version??headVersion(store.state,id),prior=loaded.heads.get(key)??(version?{version,rec:store.state.records.get(refKey({id,version}))}:null);return {prior,record:{ref:{id,version:version+1},subjectId:subject,scope,world:'internal',sourceRefs:refs,payload:{kind:'referent',class:SEMANTIC_CLASS,stableEntityId:id,displayNames:[],attributes},valid:{},commitSequence:0},version};};
 let desired=null;const persistence=[],skip=new Set();
 for(let round=0;round<=S.coverage.length+S.evolved.length+1&&!desired;round++){
  try{
   const d=semanticDesired(S,ctx);
   for(const [key,{attributes,refs}] of d){
    if(key==='meta'||skip.has(key))continue;
    if(injectPersistenceFault?.(key,round)){const m=/^(win|evo):(\d+)$/u.exec(key);throw SEM_ERR('injected persistence fault',m[1]==='win'?{semanticWindow:Number(m[2])}:{semanticWave:Number(m[2])});} // test-only fault injection (F1-A9)
    const {prior,record}=recordOf(key,attributes,refs);
    if(prior?.rec&&stable(semanticAttributes(prior.rec))===stable(attributes)&&stable(prior.rec.sourceRefs)===stable(refs))continue;
    try{validateSemanticRecord(store,record,prior?.rec??null,execution);}catch(error){const m=/^(win|evo):(\d+)$/u.exec(key);throw SEM_ERR(error.message,m[1]==='win'?{semanticWindow:Number(m[2])}:{semanticWave:Number(m[2])});}
   }
   desired=d;
  }catch(error){
   if(error.semanticWindow!==undefined){
    const k=error.semanticWindow,again=persistence.some(f=>f.window===k);persistence.push({window:k,error:error.message});
    // F3-AA3: a window failing again in the same pass (its item-free record fails too) is a record-level fault: the record
    // is not written in this pass (a prior record stays; a never-written one is re-formed by the next pass from its
    // sources). No turn is marked dead or absent and the failure counts once (one detFail per pass).
    if(again)skip.add(`win:${k}`);
    else S=failWindowInState(S,k,error.message,{maxAttempts:ledger.opts.maxFormationAttempts});
   }
   else if(error.semanticWave!==undefined){const w=error.semanticWave,again=persistence.some(f=>f.wave===w);persistence.push({wave:w,error:error.message});if(again)skip.add(`evo:${w}`);else S=failWaveInState(S,w,error.message);}
   else if(error.semanticTurn!==undefined){persistence.push({turn:error.semanticTurn,error:error.message});S.uncovered=S.uncovered.filter(n=>n!==error.semanticTurn);}
   else throw error;
  }
 }
 if(!desired)throw Object.assign(new Error('semantic persistence did not converge'),{persistence});
 // F3-AA3: failure state of the records that were not written goes to meta (backoff in passes, abandon rule as for any
 // failure: tries >= maxFormationAttempts, or a deterministic failure twice; record-level faults are deterministic).
 const windowFailures={},pass=Number.isSafeInteger(S.pass)?S.pass:0,maxTries=ledger.opts.maxFormationAttempts??5;
 const attempted=new Set([...reformed.map(k=>`win:${k}`),...[...rerunEvo].map(w=>`evo:${w}`)]);
 // audit_f3 P1-2 / AB3: a failed record that was not re-formed in this pass is still waiting (backoff or abandoned): its
 // entry stays and its record is NOT written (never an empty record, never its turns as absent), whether or not the fault
 // is gone; it is re-formed from its sources when due or on retryFailed (the model runs).
 const waiting=new Set();
 for(const [key,f] of Object.entries(loaded.windowFailures??{}))if(!skip.has(key)&&!attempted.has(key)&&!loaded.heads.get(key)?.version){windowFailures[key]=f;waiting.add(key);}
 for(const key of skip){
  // history: the meta entry (a record never written) and the window's own coverage (already counted once this pass)
  const m0=/^win:(\d+)$/u.exec(key),cov=m0?S.coverage.find(([k])=>k===Number(m0[1]))?.[1]:null,prev=retryFailed?null:loaded.windowFailures?.[key];
  const tries=Math.max(cov?.tries??1,(prev?.tries??0)+1),detFails=Math.max(cov?.detFails??1,(prev?.detFails??0)+1),abandoned=tries>=maxTries||detFails>=2;
  const reason=persistence.filter(f=>key===(f.window!==undefined?`win:${f.window}`:`evo:${f.wave}`)).at(-1)?.error??'record-level fault';
  windowFailures[key]={tries,detFails,kind:'record',lastReason:String(reason).slice(0,160),failedPass:pass,...(abandoned?{abandoned:true}:{nextPass:pass+2**(tries-1)})};
  const m=/^(win|evo):(\d+)$/u.exec(key),i=Number(m[2]),f=windowFailures[key];
  if(m[1]==='win'){const j=S.coverage.findIndex(([k])=>k===i);if(j>=0){const c={...S.coverage[j][1],status:abandoned?'abandoned':'failed',failure:'exception',reason:f.lastReason,tries,detFails,failedPass:pass};if(abandoned)delete c.nextPass;else c.nextPass=f.nextPass;S.coverage[j]=[i,c];}}
  else{const j=S.evolved.findIndex(([w])=>w===i);if(j>=0)S.evolved[j]=[i,{...S.evolved[j][1],status:abandoned?'abandoned':'failed',reason:f.lastReason,tries}];}
 }
 ctx.windowFailures=windowFailures;
 desired=semanticDesired(S,ctx);
 for(const key of [...skip,...waiting])desired.delete(key);
 const recordChanges=[],expectedVersions=[{id:semanticId(subject,scopeId,'meta',{epoch:loaded.epoch}),version:loaded.versions.get('meta')??0}];
 for(const [key,{attributes,refs}] of desired){
  const {prior,record,version}=recordOf(key,attributes,refs);
  if(prior?.rec&&stable(semanticAttributes(prior.rec))===stable(attributes)&&stable(prior.rec.sourceRefs)===stable(refs))continue;
  recordChanges.push(record);
  if(key!=='meta')expectedVersions.push({id:record.ref.id,version});
 }
 await guard();
 if(recordChanges.length)await store.port.apply({draftId:'semantic-'+randomUUID(),actorId:execution.caller.instanceId,authorityRef:execution.grantRef,expectedVersions,sourceEvidence:recordChanges.flatMap(r=>r.sourceRefs),recordChanges,relationChanges:[],purpose:'correct: semantic ledger formation'},execution);
 const failedWindows=S.coverage.filter(([,c])=>c.status==='failed').map(([k,c])=>({window:k,reason:c.reason??null,failure:c.failure??null,tries:c.tries??0,nextPass:c.nextPass??null}));
 const abandonedWindows=S.coverage.filter(([,c])=>c.status==='abandoned').map(([k,c])=>({window:k,reason:c.reason??null,failure:c.failure??null,tries:c.tries??0}));
 const failedStages=[...S.evolved.filter(([,c])=>['failed','abandoned'].includes(c.status)).map(([wave,c])=>({stage:'evolution',wave,status:c.status})),...(S.gapFill??[]).filter(([,c])=>['failed','abandoned'].includes(c.status)).map(([wave,c])=>({stage:'gapFill',wave,status:c.status}))];
 const status=diag.blocked?'blocked':diag.retryPending?'retryable':failedWindows.length||abandonedWindows.length||failedStages.length?'partial':'completed';
 let organizationResult;
 if(!deferOrganization&&features?.['knowledge.autonomousOrganization']===true&&!diag.blocked){try{organizationResult=await runSemanticOrganization({store,execution,opts,callModel,authorize:guard,now});}catch(error){organizationResult={status:'retryable',reason:String(error.message).slice(0,200)};}}
 const taskProgress=hash(stable([S.coverage.map(([k,c])=>[k,c.status,c.tries??0,c.status==='failed'&&Number.isSafeInteger(c.nextPass)?Math.max(0,c.nextPass-pass):null]),S.evolved.map(([k,c])=>[k,c.status,c.tries??0]),organizationResult?.batch??null,organizationResult?.pendingBatches??null]));
 return {...diag,taskProgress,...((abandonedWindows.length||failedStages.length)&&!failedWindows.length&&!diag.retryPending&&!diag.blocked&&!organizationPending(organizationResult)?{taskTerminal:true}:{}),...(organizationResult?{organization:organizationResult}:{}),committedRecords:recordChanges.length,formedWindows:nowFormed,evolvedWaves:S.evolved.length,engine,status:diag.blocked?'blocked':diag.retryPending?'retryable':organizationPending(organizationResult)?(organizationResult.status==='retryable'?'retryable':'partial'):status,
  ...(diag.blocked?{reason:diag.blocked.reason}:{}),failedWindows,abandonedWindows,failedStages,...(persistence.length?{persistenceFailures:persistence}:{}),...(reformed.length?{reformedWindows:reformed}:{}),
  ...(unresolvedRefs.length?{unresolvedRefs}:{}),...(droppedRefs?{droppedRefs}:{}),...(pendingPasses?{pendingRefPasses:pendingPasses}:{}),...(expired?{pendingRefsExpired:true}:{})};
}
/** F3-A3: product discovery for formation/evolution: a RetrievalWorkspace over the formation turns (the filestore's
 *  visible captures, numbered as the ledger numbers them). Prefix-safe: each call ranks only turns up to the end of its
 *  anchor turns (the window being formed, or the wave's fresh objects), and its objects partition holds only the
 *  allowed objects (earlier waves), so neither BM25 statistics nor candidates can see a later turn or object. */
export function productDiscover({ledger,histTurns,root=null}){
 // F4-AB5: one pass shares one turn BM25 (VisibleLexical) and one ClaimIndex, synced incrementally to each call's prefix
 // (formation windows advance monotonically, so each sync only adds the new turns), plus the object-partition cache.
 // Entities and objects come from the view of the allowed objects' window prefix (never from later windows). Bounded query
 // cost per call: the input texts are searched as up to 2 chunks of <= 300 characters, with the last 3 anchor turns.
 const turns=histTurns.map(t=>({turn:t.turn,time:t.time,user:t.user??'',assistant:t.assistant??''}));
 const times=turns.map(t=>timestampOf(t.time)),dir=root??os.tmpdir(),cache={},W=ledger.opts?.window??SEMANTIC_DEFAULTS.window; // times parsed once per pass
 let lexical=null,claims=null;
 return async(mode,input={})=>{
  const anchors=(input.anchorTurns??[]).filter(Number.isSafeInteger);
  const end=Number.isSafeInteger(input.maxTurn)?input.maxTurn:anchors.length?Math.max(...anchors):0;
  const eligible=new Set();for(let i=0;i<turns.length;i++)if(turns[i].turn<=end)eligible.add(i);
  const allowed=input.allowedObjectIds instanceof Set?input.allowedObjectIds:new Set();
  let maxWindow=-1;for(const o of typeof ledger.objects==='function'?ledger.objects():ledger.view().objects)if(allowed.has(o.id)&&Number.isSafeInteger(o.window)&&o.window>maxWindow)maxWindow=o.window;
  const windowEnd=(maxWindow+1)*W,view=ledger.view({visible:t=>Number.isInteger(t)&&t<=windowEnd});
  const ids=[...allowed].sort();
  lexical??=new VisibleLexical(dir);claims??=new ClaimIndex(dir);
  const ws=new RetrievalWorkspace({turns,times,eligible,root:dir,cache,lexical,claims,
   ledger:{view:{objects:view.objects.filter(o=>allowed.has(o.id)),entities:view.entities},version:`allow:${createHash('sha256').update(ids.join(',')).digest('hex').slice(0,16)}:${windowEnd}`,visibleWindows:windowEnd},
   purpose:mode==='evolution'?'evolution':mode==='gapfill'?'gapfill':'formation',snapshotKey:`end:${end}`});
  const joined=(input.texts??[]).map(t=>String(t??'')).join('\n'),chunks=[];for(let k=0;k<joined.length&&chunks.length<2;k+=300)chunks.push(joined.slice(k,k+300));
  const out=await ws.discover(mode,{...input,texts:chunks,anchorTurns:[...new Set(anchors)].sort((a,b)=>a-b).slice(-3)});
  return {...out,diagnostics:{...out.diagnostics,eligibleTurns:eligible.size,windowEnd:end,partitionBuilds:cache.builds??0}};
 };
}
/** F1-A3: discard the derived semantic state of a scope (soft delete: the current epoch's meta record goes behind a
 *  deletion barrier, every older record becomes unreadable) and re-form from the raw history on the next pass. */
export async function semanticReform({store,execution,deleteRecord}){
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId,epoch=semanticEpoch(store.state,subject,scopeId);
 const id=semanticId(subject,scopeId,'meta',{epoch}),version=headVersion(store.state,id);
 if(!version)return {status:'nothing_to_reform',epoch};
 await deleteRecord({id,version});
 return {status:'reform_scheduled',previousEpoch:epoch,epoch:semanticEpoch(store.state,subject,scopeId)};
}
// Read side: SemanticLedger + KnowledgeIndex rebuilt from committed records, cached per (semantic record versions,
// policy stamp): F1-A7 the stamp uses the ledger record versions, not the store sequence, so captures never force a
// rebuild. Visibility follows `now`: a turn is visible when some turn at or after it was recorded by then.
const semanticReadCache=new WeakMap(),semanticStampCache=new WeakMap();
// The authoritative state fold advances sequence on every commit. Repeated reads
// of that exact physical state need not hash every window ID again. Full replay
// independently computes the stamp and bypasses this cache.
function readSemanticStamp(store,subject,scopeId,fullReplay){
 if(fullReplay)return semanticStamp(store,subject,scopeId);
 const state=store.state,mark=stable([state.sequence,store.generation,state.deletedIds.size,state.deleted.size,state.expiredBodies?.size??0]);
 let c=semanticStampCache.get(state);if(!c||c.mark!==mark){c={mark,scopes:new Map()};semanticStampCache.set(state,c);}
 const key=stable([subject,scopeId]);if(!c.scopes.has(key)){if(c.scopes.size>=16)c.scopes.delete(c.scopes.keys().next().value);c.scopes.set(key,semanticStamp(store,subject,scopeId));}return c.scopes.get(key);
}
function semanticStamp(store,subject,scopeId){
 const s=store.state,epoch=semanticEpoch(s,subject,scopeId),metaId=semanticId(subject,scopeId,'meta',{epoch}),mv=headVersion(s,metaId);
 const parts=[epoch,mv];
 const ma=mv?semanticAttributes(s.records.get(refKey({id:metaId,version:mv}))):null;
 if(ma)for(let k=0;k<(ma.windows??0);k++){const key=`win:${k}`,g=semanticGen(s,subject,scopeId,key,epoch);parts.push(g,headVersion(s,semanticId(subject,scopeId,key,{epoch,gen:g})));const w=Math.floor(k/ma.size.wave);if(((k+1)%ma.size.wave===0||k===ma.windows-1)&&w<(ma.waves??0)){const ek=`evo:${w}`,eg=semanticGen(s,subject,scopeId,ek,epoch);parts.push(eg,headVersion(s,semanticId(subject,scopeId,ek,{epoch,gen:eg})));}}
 return parts;
}
// [V6 ARCH-NOTE] 读侧核心：缓存键包括权限、代次、已形成记录、可见时间和控制事件；命中时复用投影，不代表已实现变化后的全量差分。
export function readNativeSemantic(store,execution,{now=new Date().toISOString(),day,timeZone,through,selfNames=[],queryMode='reconstruct',fullReplay=false}={}){
 through=readCut(store.state,{now,through,queryMode});
 const subject=execution.subjectId,scopeId=execution.authorizedScope.memoryScopeId;
 if(!store.trust.verify(execution)?.scopes.has(scopeId)||!store.activeScope(scopeId,execution))throw Error('semantic read: scope unavailable');
 const stamp=stable([readSemanticStamp(store,subject,scopeId,fullReplay),store.generation,store.policyFor(subject,scopeId)??null,subject,execution.authorizedScope,execution.grantRef,store.state.deletedIds.size,store.state.deleted.size,store.state.expiredBodies?.size??0,timeZone,through??null,selfNames]);
 let per=fullReplay?new Map():semanticReadCache.get(store);if(!per){per=new Map();semanticReadCache.set(store,per);}
 const slot=`${scopeId}|${through??''}`;let entry=per.get(slot);
 if(entry?.stamp!==stamp){
  const replay={decodedRecords:0,reusedRecords:0};
  let loaded=loadSemantic(store,execution,{through,fragments:fullReplay?undefined:fragmentCache(store),metrics:replay}),status='ok',reason=null;
  const tz=timeZone??loaded?.timeZone??SEMANTIC_DEFAULTS.timeZone,settings={timeZone:tz,...(selfNames.length?{selfNames}:{})};
  // Reuse only exact text-match subresults. Scope/grant/deletion changes drop the memo.
  const memoScope=stable([subject,execution.authorizedScope,execution.grantRef,store.generation,store.state.deletedIds.size,store.state.deleted.size,store.state.expiredBodies?.size??0]);
  const mentionCache=fullReplay?undefined:entry?.memoScope===memoScope?entry.mentionCache:{};
  const groupCache=fullReplay?undefined:entry?.memoScope===memoScope?entry.groupCache:{};
  let ledger=new SemanticLedger(loaded.state?{window:loaded.W,wave:loaded.V,...settings}:settings,{mentionCache});
  if(loaded.state){try{ledger.importState(loaded.state);}catch(error){if(!needsReform(error))throw error;status='needs_reform';reason=error.message;ledger=new SemanticLedger(settings);loaded={...loaded,turnMap:new Map()};}}
  else status='empty';
  const sourceTurn=new Map();for(const [n,t] of loaded.turnMap??new Map())for(const r of [...(t.user?[t.user]:[]),...t.assistants])sourceTurn.set(sourceIdentity(r),n);
  entry={stamp,status,reason,ledger,memoScope,mentionCache,groupCache,latestDependencyGraph:entry?.latestDependencyGraph,timeZone:tz,turns:loaded.turnMap??new Map(),quoteEvidence:loaded.quoteEvidence??new Map(),revisionCommits:loaded.revisionCommits??new Map(),sourceTurn,formedSlots:(loaded.windows??0)*(loaded.W??0),projections:new Map(),metrics:{projections:0,reused:0,eventScans:0,replay}};if(per.size>=8&&!per.has(slot))per.delete(per.keys().next().value);per.set(slot,entry);
 }
 const limit=Date.parse(now);if(!Number.isFinite(limit))throw new Error('invalid read time');
 // lastVisibleTurn (returned below): the highest LEDGER turn (1-based) of a FORMED window whose time is <= now. Turns of
 // a trailing window that is not complete yet are not formed, so they are not ledger turns: with window 4, a 17-turn
 // history gives 16 and a 9-turn history gives 8 (intended). Every evidence turn of the view lies in 1..lastVisibleTurn.
 // A semantic window is usable only when every source that participated in its
 // formation is visible. The independent raw source lane still exposes partial turns.
 const visibleSet=new Set();let last=0;
 for(const [n,t] of entry.turns){const refs=[...(t.user?[t.user]:[]),...t.assistants];if(refs.length&&refs.every(r=>{const src=tieredSourceMetadata(store.state,subject,scopeId,r);return src&&Date.parse(src.time)<=limit&&(through===undefined||src.binding.recordedCommit<=through);})){visibleSet.add(n);last=Math.max(last,n);}}
 // Deleted/failed slots have no live objects; preserve the ordinal prefix.
 // Partial live slots are never admitted by this exception.
 const visible=n=>visibleSet.has(n)||Number.isSafeInteger(n)&&n>=1&&n<=last&&!entry.turns.has(n),d=day??tieredDay(limit,entry.timeZone);
 const {ledger}=entry,visibleWindows=ledger.visibleWindows(visible);
 const evidence=n=>{const t=entry.turns.get(n);return t&&visible(n)?[...(t.user?[t.user]:[]),...t.assistants].map(r=>structuredClone(r)):[];};
 const quoteEvidenceOf=o=>{const q=entry.quoteEvidence.get(aliasEvidenceKey(o)??o?.id);return q&&q.quote===o.quote&&q.quoteTurn===o.quoteTurn&&visible(q.quoteTurn)&&(!o.sourceRole||o.sourceRole===q.ref.role)?structuredClone(q.ref):null;};
 const evidenceOf=o=>[...new Map([...new Set([o.quoteTurn,...(o.turns??[])])].flatMap(evidence).map(r=>[sourceIdentity(r),r])).values()];
 // One event catalogue per committed state/cut; evaluate time visibility separately.
 const eventStamp=stable([store.state.sequence,through??null,store.state.deleted.size,store.state.deletedIds.size,store.state.expiredBodies?.size??0]);
 if(entry.eventState!==store.state||entry.eventStamp!==eventStamp){entry.controlEvents=semanticControlCatalog(store,execution,through??store.state.sequence,{fullReplay,metrics:entry.metrics});entry.eventState=store.state;entry.eventStamp=eventStamp;entry.metrics.eventScans++;}
 const {semantic_topic:events,semantic_identity:identityEvents,semantic_organization:organizationEvents}=visibleControlEvents(entry.controlEvents,limit);
 const reviewEvolution=store.config?.features?.['knowledge.autonomousOrganization']===true;
 const bindingIndex=raw=>{const keys=objectIdentities(raw.objects,o=>evidenceAnchor(entry.quoteEvidence.get(o.id)?.ref));return createControlBindings(raw,{identityOf:o=>o?stableObjectIdentity(keys.get(o.id)):null,evidenceOf,commitOf:id=>entry.revisionCommits.get(id)??null});};
 const bindEventsWith=(raw,es,onIndex)=>{const index=bindingIndex(raw);onIndex?.(index);return Object.fromEntries(Object.entries(es).map(([kind,rows])=>[kind,rebindControlEvents(rows,index)]));};
 const sourceRevisionOf=o=>hash(JSON.stringify([evidenceAnchor(quoteEvidenceOf(o)),evidenceOf(o).map(sourceIdentity).sort()]));
 let freshBindingMetadata;
 const projectFresh=(subset=visible,projectionDay=d,track=false)=>projectSemantic({ledger,visible:n=>visible(n)&&subset(n),day:projectionDay,topicEvents:events,identityEvents,organizationEvents,reviewEvolution,groupCache:track?entry.groupCache:undefined,bindEvents:(raw,es)=>bindEventsWith(raw,es,track?index=>{freshBindingMetadata=index;}:undefined),sourceRevisionOf,previousDependencyGraph:track?entry.latestDependencyGraph:undefined,dependencyMetrics:track?(entry.metrics.dependency={}):undefined,evidenceOf:o=>[...new Map([...new Set([o.quoteTurn,...(o.turns??[])])].filter(subset).flatMap(evidence).map(r=>[sourceIdentity(r),r])).values()]});
 // Ledger stamp guarantees identical formed knowledge; visible events include their
 // validity at this time. Unformed captures alone do not invalidate cognition.
 const ik=stable([queryMode==='known'||through!==undefined,visibleWindows,d,last,[...visibleSet],reviewEvolution,[events,identityEvents,organizationEvents].map(es=>es.map(e=>[e.eventId,e.sequence,e.sourcesValid,e.retainedAfterCleanup??false]))]);
 let cached=entry.projections.get(ik);
 if(!cached){const projection=projectFresh(visible,d,true);entry.latestDependencyGraph=projection.dependencyGraph;cached={projection:structuredClone(projection),bindingMetadata:freshBindingMetadata,ledger:ledgerReader(ledger,visible,d,{historical:queryMode==='known'||through!==undefined||visibleWindows!==ledger.coverage().size}),index:indexReader(buildKnowledgeIndex(projection.view,{coverage:new Map([...ledger.coverage()].filter(([k])=>k<visibleWindows)),uncoveredTurns:ledger.uncoveredTurns().filter(visible)}))};entry.metrics.projections++;if(entry.projections.size>=4)entry.projections.delete(entry.projections.keys().next().value);}
 else{entry.metrics.reused++;entry.projections.delete(ik);}
 entry.projections.set(ik,cached);
 const project=(subset,projectionDay=d)=>subset===undefined&&projectionDay===d?structuredClone(cached.projection):structuredClone(projectFresh(subset,projectionDay));
 const {rawView,baseView,view,identities,organization,topicProjection,structuralIssues,dependencyGraph,controlEvents}=project();
 const bindingMetadata=cached.bindingMetadata??=bindingIndex(rawView);
 if(!cached.knowledgeIdentities){const keys=objectIdentities(rawView.objects,o=>evidenceAnchor(entry.quoteEvidence.get(o.id)?.ref)),revisions=revisionGraph(rawView.objects);cached.knowledgeIdentities=new Map(rawView.objects.map(o=>{const root=revisions.describe(o.id)?.rootRevisionId;return [o.id,{knowledgeIdentity:stableObjectIdentity(keys.get(root)),revisionIdentity:stableObjectIdentity(keys.get(o.id))}];}));}
 const knowledgeIdentityOf=o=>{const id=o?.id,k=cached.knowledgeIdentities.get(id);if(!k)return null;
  const q=entry.quoteEvidence.get(id)?.ref,b=q&&store.state.sources.get(sourceKey(q,subject,scopeId)),revisionCommitSequence=entry.revisionCommits.get(id)??null;
  // Physical record version commit, NOT a claim that the model first learned the fact then.
  return {...structuredClone(k),knowledgeScopeId:scopeId,sourceRecordedCommit:b?.recordedCommit??null,sourceRecordedAt:store.state.commitIndex.get(b?.recordedCommit)?.committedAt??null,revisionCommitSequence,revisionCommittedAt:store.state.commitIndex.get(revisionCommitSequence)?.committedAt??null};};
 // F3-A1: the knowledge index is kept in the read cache (per version stamp, visible windows and day) and returned with
 // the view; turnOfSource maps a visible source back to its ledger turn (for relation anchors).
 const turnOfSource=ref=>{const n=ref&&entry.sourceTurn.get(sourceIdentity(ref));return Number.isSafeInteger(n)&&visible(n)?n:null;};
 return {reviewEvolution:store.config?.features?.['knowledge.autonomousOrganization']===true,status:entry.status,...(entry.reason?{reason:entry.reason}:{}),throughSequence:through??store.state.sequence,queryMode,ledger:cached.ledger,view,project,structuralIssues,dependencyGraph,index:cached.index,projectionMetrics:structuredClone({...entry.metrics,mentionMatching:{computed:entry.mentionCache?.computed??null,reused:entry.mentionCache?.reused??0},groupProjection:{computed:entry.groupCache?.computed??null,reused:entry.groupCache?.reused??0}}),formedSlots:entry.formedSlots,formedTurnSources:n=>{const t=entry.turns.get(n);return t?[...(t.user?[t.user]:[]),...t.assistants].map(r=>structuredClone(r)):[];},visibleWindows,lastVisibleTurn:last,evidence,evidenceOf,quoteEvidenceOf,knowledgeIdentityOf,controlBindingOf:id=>bindingMetadata.metadata(id),topicProjection,topicEvents:controlEvents.topicEvents,identities,identityEvents:controlEvents.identityEvents,organization,organizationEvents:controlEvents.organizationEvents,rawView,baseView,turnOfSource,failures:structuredClone(queryMode==='known'||through!==undefined?{...ledger.failures(),failed:ledger.failures().failed.filter(x=>x.window<visibleWindows),abandoned:ledger.failures().abandoned.filter(x=>x.window<visibleWindows)}:ledger.failures())};
}
/** Read-only Champion input: preserve formed turn IDs, then append unformed sources. All raw records
 * come from the same authorized source snapshot; deleted/future slots are never reused. */
// [V6 ARCH-NOTE] 跨 formed/unformed 的桥：稳定 sourceId/sourceVersion -> 视图 turn（1-based）-> 检索数组 index（0-based）；保持不可见空槽。
export function championSnapshot(store,execution,{now=new Date().toISOString(),timeZone,selfNames=[],through,queryMode='reconstruct'}={}){
 const read=readNativeSemantic(store,execution,{now,timeZone,selfNames,through,queryMode});
 const {rows}=sourceSnapshot(store,execution,now,read.throughSequence);
 const key=r=>JSON.stringify([r.sourceId,r.sourceVersion]),byRef=new Map(rows.map(r=>[key(r.source),r])),used=new Set(),turns=[],refs=new Map(),recordTurns=new Map();
 const scopeId=execution.authorizedScope.memoryScopeId;
 const push=(n,rs)=>{
  const users=rs.filter(r=>r.role==='user'),assistants=rs.filter(r=>r.role==='assistant');
  const time=(users[0]??assistants[0])?.time??null;
  turns[n-1]={turn:n,time,user:users.map(r=>r.user).join('\n'),assistant:assistants.map(r=>r.assistant).join('\n')};
  if(rs.length)refs.set(n,rs.map(r=>({...r.source,scopeId,turn:n,time:r.time,role:r.role})));
  for(const r of rs){const src=tieredSource(store.state,execution.subjectId,scopeId,r.source);if(src)recordTurns.set(refKey(src.binding.result.ref),n-1);}
 };
 const formed=read.formedSlots;
 for(let n=1;n<=formed;n++){
  const rs=read.formedTurnSources(n);
  for(const r of rs)used.add(key(r));
  const found=rs.map(r=>byRef.get(key(r))).filter(Boolean);push(n,found);
 }
 // Keep each unformed user/assistant exchange together; never cross source visibility.
 let group=[];const flush=()=>{if(group.length){push(turns.length+1,group);group=[];}};
 for(const r of rows){if(used.has(key(r.source)))continue;if(r.role==='user')flush();group.push(r);}flush();
 return {turns,refs,recordTurns,read,sources:rows.map(r=>({...r.source,time:r.time,role:r.role})),sourceTexts:new Map(rows.map(r=>[key(r.source),r.user||r.assistant||'']))};
}
/** Owner-side evidence snapshot for external D07 evaluators. No labels, queries, or writes to the runtime. */
export function semanticAuditSnapshot(store,execution,{now,timeZone,selfNames=[],through,queryMode='reconstruct'}={}){
 const snap=championSnapshot(store,execution,{now,timeZone,selfNames,through,queryMode}),read=snap.read;
 const refs=[...snap.refs].map(([turn,rs])=>[turn,rs.map(r=>({...r,text:snap.sourceTexts.get(JSON.stringify([r.sourceId,r.sourceVersion]))??null}))]);
 const visible=n=>snap.refs.has(n)&&n<=read.lastVisibleTurn;
 const visibleWindows=read.ledger.visibleWindows(visible),lastVisibleTurn=visibleWindows*read.ledger.opts.window;
 const {view}=read.project(visible,read.view.day),keys=['objects','links','states','aliases','possibleAliases','entities','situations','accounts','topics','groups','possibleDuplicates','possibleDuplicateFlags','unallocatedRepayments','state','day','identityReviews','identityWithheld','identityMigrated','experiences','identityCandidates','relationCandidates','noteBranches','noteVersions'];
 const projected=Object.fromEntries(keys.filter(k=>view?.[k]!==undefined).map(k=>[k,view[k]]));
 return {schema:'che.semantic.audit-snapshot/v1',scopeId:execution.authorizedScope.memoryScopeId,now,queryMode:read.queryMode,readRevision:read.throughSequence,status:read.status,visibleWindows,lastVisibleTurn,window:read.ledger.opts.window,coverage:[...read.ledger.coverage()].filter(([k])=>k<visibleWindows),uncoveredTurns:read.ledger.uncoveredTurns().filter(visible),sources:snap.sources,turnSources:refs,view:projected};
}
/** Host-facing snapshot of the read view: committed knowledge objects with the sources that evidence them. */
export function semanticSnapshot(read){
 return {status:read.status,...(read.reason?{reason:read.reason}:{}),throughSequence:read.throughSequence,queryMode:read.queryMode,visibleWindows:read.visibleWindows,structuralIssues:read.structuralIssues??[],dependencyCoverage:{nodes:read.dependencyGraph?.rows.length??0,unresolved:read.dependencyGraph?.missing.length??0},
  objects:(read.view?.objects??[]).map(o=>({...o,...(read.knowledgeIdentityOf?.(o)??{}),sourceRefs:read.evidence(o.quoteTurn),quoteEvidence:read.quoteEvidenceOf(o)})),accounts:read.view?.accounts??[],entities:read.view?.entities??[],groups:read.view?.groups??[],noteBranches:read.view?.noteBranches??[],noteVersions:read.view?.noteVersions??[],topics:read.view?.topics??[],experiences:read.view?.experiences??[],relationCandidates:read.view?.relationCandidates??[],identityCandidates:read.view?.identityCandidates??[],...(read.view?.identityReviews?{identityReviews:read.view.identityReviews,identityWithheld:read.view.identityWithheld,identityMigrated:read.view.identityMigrated}:{}),
  ...(read.failures&&(read.failures.failed.length||read.failures.abandoned.length)?{failures:read.failures}:{})};
}

// Topic control records are held in the SAME append-only Ledger and use its CAS/authority contract.
function semanticControlCatalog(store,execution,through,{fullReplay=false,metrics}={}){
 const scope=execution.authorizedScope,subject=execution.subjectId,out=[];
 // The physical state maintains the class directory as part of its normal fold.
 // Full replay independently scans all records to detect index omissions.
 if(metrics)metrics.controlRecordCandidates=fullReplay||!store.state.referentClassRefs?store.state.records.size:(store.state.referentClassRefs.get(CONTROL_CLASS)?.size??0);
 for(const r of referentClassRecords(store.state,CONTROL_CLASS,{full:fullReplay})){
  const kind=r.payload?.attributes?.kind;
  if(r.payload?.class!==CONTROL_CLASS||!['semantic_topic','semantic_identity','semantic_organization'].includes(kind)||r.subjectId!==subject||r.scope.memoryScopeId!==scope.memoryScopeId||r.commitSequence>through||store.state.deletedIds.has(r.ref.id)||store.state.deleted.has(refKey(r.ref))||!store.canReadRecord(r,execution,scope))continue;
  const e=controlEntry(r),at=Date.parse(e.at);if(!Number.isFinite(at))continue;
  let sourceReadyAt=-Infinity,cleanedReadyAt=-Infinity,otherUnavailable=false,cleaned=0;const sourceAvailability=[];
  for(const ref of r.sourceRefs){const src=tieredSourceMetadata(store.state,subject,scope.memoryScopeId,ref),rr=src&&store.state.records.get(refKey(src.binding.result.ref));const time=src?Date.parse(src.time):NaN;
   if(src&&rr&&src.binding.recordedCommit<=through&&Number.isFinite(time)&&store.canReadRecord(rr,execution,scope)){sourceReadyAt=Math.max(sourceReadyAt,time);cleanedReadyAt=Math.max(cleanedReadyAt,time);sourceAvailability.push({sourceId:ref.sourceId,sourceVersion:ref.sourceVersion,status:'available'});continue;}
   sourceReadyAt=Infinity;
   const binding=store.state.sources.get(sourceKey(ref,subject,scope.memoryScopeId)),deletion=binding?.deletedBy&&store.state.deletions.get(binding.deletedBy),bt=Date.parse(binding?.occurredAt??binding?.receivedAt);
   if(deletion?.mode==='original_history'&&Number.isSafeInteger(binding.recordedCommit)&&binding.recordedCommit<=through&&Number.isFinite(bt)){cleaned++;cleanedReadyAt=Math.max(cleanedReadyAt,bt);sourceAvailability.push({sourceId:ref.sourceId,sourceVersion:ref.sourceVersion,status:'original_history_cleaned'});}
   else otherUnavailable=true;
  }
  const retainedAfterCleanup=kind==='semantic_organization'&&e.operation?.type==='experience'&&cleaned>0&&!otherUnavailable;

  const keepInvalid=kind==='semantic_identity'||kind==='semantic_organization'&&['identity_candidate','experience','relation_candidate','relation_review'].includes(e.operation?.type);
  out.push({kind,e,at,sourceReadyAt,keepInvalid,retainedAfterCleanup,cleanedReadyAt,sourceAvailability});
 }
 return out;
}
function visibleControlEvents(catalog,limit){const out={semantic_topic:[],semantic_identity:[],semantic_organization:[]};for(const {kind,e,at,sourceReadyAt,keepInvalid,retainedAfterCleanup,cleanedReadyAt,sourceAvailability} of catalog){if(at>limit)continue;const sourcesValid=sourceReadyAt<=limit;if(sourcesValid||keepInvalid)out[kind].push({...structuredClone(e),sourcesValid,...(retainedAfterCleanup&&cleanedReadyAt<=limit?{retainedAfterCleanup:true,sourceAvailability:structuredClone(sourceAvailability)}:{})});}return out;}
function validateControlTransition(read,event,sourceRefs){
 const candidate={...event,sourceRefs,sequence:event.cut+1,sourcesValid:true};
 const next=projectSemantic({ledger:read.ledger,visible:n=>n<=read.lastVisibleTurn,day:read.view.day,reviewEvolution:read.reviewEvolution,topicEvents:[...read.topicEvents,...(event.kind==='semantic_topic'?[candidate]:[])],identityEvents:[...read.identityEvents,...(event.kind==='semantic_identity'?[candidate]:[])],organizationEvents:[...read.organizationEvents,...(event.kind==='semantic_organization'?[candidate]:[])],evidenceOf:read.evidenceOf,sourceRevisionOf:o=>read.rawView.sourceDependencyVersions?.get(o.id)??null});
 assertProjectionTransition(read,next,event.eventId);
 return next;
}
export async function recordSemanticTopic({store,execution,input,opts,authorize,at}){
 const now=at??new Date().toISOString(),scope=execution.authorizedScope,subject=execution.subjectId;
 if(!input||Object.keys(input).some(k=>!['eventId','cut','reason','operation'].includes(k))||typeof input.eventId!=='string'||!/^[-_A-Za-z0-9]{1,80}$/u.test(input.eventId)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1024||!Number.isSafeInteger(input.cut))throw Error('topic: invalid host request');
 const id=controlKey(subject,scope.memoryScopeId,input.eventId),existing=store.state.records.get(refKey({id,version:1}));
 if(existing){const a=controlEntry(existing);if(a?.kind==='semantic_topic'&&a.cut===input.cut&&a.reason===input.reason&&stable(a.operation)===stable(input.operation))return {status:'duplicate',sequence:existing.commitSequence};throw Error('topic: event ID already used');}
 if(input.cut!==store.state.sequence)throw Error('topic: catalog cut changed');
 const read=readNativeSemantic(store,execution,{now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]});
 const {objects,affected,...prepared}=prepareCognitiveChange(read,'topic',input.operation,input.eventId,{modelTopic:input.reason==='Dreaming evidence-bound organization'});
 const sourceRefs=[...new Map(affected.flatMap(id=>read.evidenceOf(objects.get(id))).map(r=>[sourceIdentity(r),r])).values()];
 if(!sourceRefs.length||!prepared.memberRefs.length)throw Error('topic: evidence required');
 const event={eventId:input.eventId,kind:'semantic_topic',cut:input.cut,reason:input.reason,at:now,...prepared};
 const nextProjection=validateControlTransition(read,event,sourceRefs),change=changedDependencies(read.dependencyGraph,nextProjection.dependencyGraph);
 const record={ref:{id,version:1},subjectId:subject,scope,world:'internal',sourceRefs,payload:{kind:'referent',class:CONTROL_CLASS,stableEntityId:id,displayNames:[],attributes:event},valid:{},commitSequence:0};
 await authorize();if(input.cut!==store.state.sequence)throw Error('topic: catalog cut changed');
 const receipt=await store.port.apply({draftId:id,actorId:execution.caller.instanceId,authorityRef:execution.grantRef,expectedVersions:[{id,version:0}],sourceEvidence:sourceRefs,recordChanges:[record],relationChanges:[],purpose:'cognition control event'},execution);
 return {status:'recorded',sequence:receipt.sequence,topicId:input.operation.topicId,dependencyChanges:{changed:change.changed.length,affected:change.affected.length,needsReview:change.affected.filter(x=>x.status==='needs_review').length}};
}

export async function recordSemanticIdentity({store,execution,input,opts,authorize}){
 const now=new Date().toISOString(),scope=execution.authorizedScope,subject=execution.subjectId;
 if(!input||Object.keys(input).some(k=>!['eventId','cut','reason','operation'].includes(k))||typeof input.eventId!=='string'||!/^[-_A-Za-z0-9]{1,80}$/u.test(input.eventId)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1024||!Number.isSafeInteger(input.cut))throw Error('identity: invalid host request');
 const id=controlKey(subject,scope.memoryScopeId,input.eventId),existing=store.state.records.get(refKey({id,version:1}));
 if(existing){const a=controlEntry(existing);if(a?.kind==='semantic_identity'&&a.cut===input.cut&&a.reason===input.reason&&stable(a.operation)===stable(input.operation))return {status:'duplicate',sequence:existing.commitSequence};throw Error('identity: event ID already used');}
 if(input.cut!==store.state.sequence)throw Error('identity: catalog cut changed');
 const read=readNativeSemantic(store,execution,{now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]});
 const {objects,affected,...prepared}=prepareCognitiveChange(read,'identity',input.operation,input.eventId);
 const sourceRefs=[...new Map(affected.flatMap(id=>read.evidenceOf(objects.get(id))).map(r=>[sourceIdentity(r),r])).values()];
 if(!sourceRefs.length||!prepared.memberRefs.length)throw Error('identity: evidence required');
 const event={eventId:input.eventId,kind:'semantic_identity',cut:input.cut,reason:input.reason,at:now,...prepared};
 const nextProjection=validateControlTransition(read,event,sourceRefs),change=changedDependencies(read.dependencyGraph,nextProjection.dependencyGraph);
 const record={ref:{id,version:1},subjectId:subject,scope,world:'internal',sourceRefs,payload:{kind:'referent',class:CONTROL_CLASS,stableEntityId:id,displayNames:[],attributes:event},valid:{},commitSequence:0};
 await authorize();if(input.cut!==store.state.sequence)throw Error('identity: catalog cut changed');
 const receipt=await store.port.apply({draftId:id,actorId:execution.caller.instanceId,authorityRef:execution.grantRef,expectedVersions:[{id,version:0}],sourceEvidence:sourceRefs,recordChanges:[record],relationChanges:[],purpose:'cognition control event'},execution);
 return {status:'recorded',sequence:receipt.sequence,surface:input.operation.surface,dependencyChanges:{changed:change.changed.length,affected:change.affected.length,needsReview:change.affected.filter(x=>x.status==='needs_review').length}};
}

export async function recordSemanticOrganization({store,execution,input,opts,authorize,at}){
 const now=at??new Date().toISOString(),scope=execution.authorizedScope,subject=execution.subjectId;
 if(!input||Object.keys(input).some(k=>!['eventId','cut','reason','operation'].includes(k))||typeof input.eventId!=='string'||!/^[-_A-Za-z0-9]{1,80}$/u.test(input.eventId)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1024||!Number.isSafeInteger(input.cut))throw Error('organization: invalid request');
 const id=controlKey(subject,scope.memoryScopeId,input.eventId),existing=store.state.records.get(refKey({id,version:1}));
 if(existing){const e=controlEntry(existing);if(e?.kind==='semantic_organization'&&stable(inferenceTypes.has(e.operation?.type)?Object.fromEntries(Object.entries(e.operation).filter(([k])=>!['dependencyVersion','dependencySchema','revises'].includes(k))):e.operation)===stable(input.operation))return {status:'duplicate',sequence:existing.commitSequence};throw Error('organization: event ID already used');}
 if(input.cut!==store.state.sequence)throw Error('organization: catalog cut changed');
 const read=readNativeSemantic(store,execution,{now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]});
 const {objects,affected,...prepared}=prepareCognitiveChange(read,'organization',input.operation,input.eventId);
 const sourceRefs=[...new Map(affected.flatMap(k=>read.evidenceOf(objects.get(k))).map(r=>[sourceIdentity(r),r])).values()];
 if(!sourceRefs.length||!prepared.memberRefs.length)throw Error('organization: evidence required');
 const event={eventId:input.eventId,kind:'semantic_organization',cut:input.cut,reason:input.reason,at:now,...prepared};
 const nextProjection=validateControlTransition(read,event,sourceRefs),change=changedDependencies(read.dependencyGraph,nextProjection.dependencyGraph);
 const record={ref:{id,version:1},subjectId:subject,scope,world:'internal',sourceRefs,payload:{kind:'referent',class:CONTROL_CLASS,stableEntityId:id,displayNames:[],attributes:event},valid:{},commitSequence:0};
 await authorize();if(input.cut!==store.state.sequence)throw Error('organization: catalog cut changed');
 const receipt=await store.port.apply({draftId:id,actorId:execution.caller.instanceId,authorityRef:execution.grantRef,expectedVersions:[{id,version:0}],sourceEvidence:sourceRefs,recordChanges:[record],relationChanges:[],purpose:'cognition control event'},execution);
 return {status:'recorded',sequence:receipt.sequence,dependencyChanges:{changed:change.changed.length,affected:change.affected.length,needsReview:change.affected.filter(x=>x.status==='needs_review').length}};
}
// [V6 ARCH-NOTE] 执行自主组织候选、补查、复核及检查点；返回结果需与队列结算契约协调。
export async function runSemanticOrganization({store,execution,opts,callModel,authorize,now=new Date().toISOString(),unit=null}){
 await authorize();const read=readNativeSemantic(store,execution,{now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]});
 const batch=nextOrganizationBatch(read,organizationBatches(read).filter(b=>!unit||organizationUnitOf(b).id===unit.id));if(!batch)return {status:'idle',reason:'no_new_evidence'};
 const cut=store.state.sequence,readOptions={now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]};
 // A raw append that does not change the formed evidence or controls need not
 // invalidate an expensive organization model response. Compare the entire
 // visible cognitive read, not just the candidate's local fingerprint.
 const stamp=r=>hash(stable([store.generation,store.policyFor(execution.subjectId,execution.authorizedScope.memoryScopeId),r.status,r.view,r.rawView,r.topicEvents,r.identityEvents,r.organizationEvents]));
 const initial=stamp(read);let validatedCut=cut;
 const isCurrent=()=>{if(store.state.sequence===validatedCut)return true;const current=readNativeSemantic(store,execution,readOptions);if(stamp(current)!==initial)return false;validatedCut=store.state.sequence;return true;};
 const planned=await planOrganization({read,batch,callModel,guard:authorize,isCurrent,now,scopeStamp:[execution.subjectId,execution.authorizedScope.memoryScopeId]});
 if(planned.status!=='ready')return planned;if(!isCurrent())return {status:'retryable',reason:'catalog_cut_changed'};const {response,allowed}=planned;
 const outcomes=[];let expectedCut=validatedCut;
 for(const [kind,ops] of [['topic',response.topics],['organization',response.organization]])for(const operation of ops){
  if(store.state.sequence!==expectedCut)return {status:'retryable',reason:'catalog_cut_changed',outcomes};
  try{
   const current=readNativeSemantic(store,execution,{now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]});
   const eventId=organizationEventId(batch,kind,operation);
   const existing=store.state.records.get(refKey({id:controlKey(execution.subjectId,execution.authorizedScope.memoryScopeId,eventId),version:1}));if(existing){outcomes.push({kind,eventId,status:'duplicate'});continue;}
   prepareCognitiveChange(current,kind,operation,eventId,{model:true,allowed});
   const input={eventId,cut:expectedCut,reason:'Dreaming evidence-bound organization',operation};
   const result=await (kind==='topic'?recordSemanticTopic:recordSemanticOrganization)({store,execution,input,opts,authorize,at:now});
   expectedCut=store.state.sequence;outcomes.push({kind,eventId,status:result.status});
  }catch(error){if(store.state.sequence!==expectedCut)return {status:'retryable',reason:'catalog_cut_changed',outcomes};outcomes.push({kind,status:'rejected',reason:String(error.message).slice(0,160)});}
 }
 const unsettled=organizationSettlement(outcomes);if(unsettled)return unsettled;
 // Same ledger, evidence-bound checkpoint. A crash before this commit replays idempotent operation IDs.
 const eventId='org-done-'+batch.fingerprint.slice(0,48),input={eventId,cut:expectedCut,reason:'Dreaming organization batch settled',operation:organizationCheckpoint(batch,response)};
 await recordSemanticOrganization({store,execution,input,opts,authorize,at:now});
 const after=readNativeSemantic(store,execution,{now,timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]});
 const pending=pendingOrganizationBatches(after,organizationBatches(after).filter(b=>!unit||organizationUnitOf(b).id===unit.id));
 return {status:'completed',outcomes,batch:batch.bucket,pendingBatches:pending.length};
}

// [V6 ARCH-NOTE] Validate the actual candidate record graph, not only its filtered view.
// Replay may hide a dead source or a pending reference; neither authorizes a new orphan record.
function validateSemanticHeads(state,next,draft,execution,rows){
 const writes=rows.filter(r=>r.payload.class===SEMANTIC_CLASS);if(!writes.length)return;
 const fail=m=>{throw Error('semantic transaction: '+m);};
 if(writes.length!==draft.recordChanges.length||draft.relationChanges.length)fail('formation requires an isolated semantic transaction');
 const subject=execution.subjectId,scope=execution.authorizedScope.memoryScopeId,epoch=semanticEpoch(state,subject,scope),metaId=semanticId(subject,scope,'meta',{epoch});
 const meta=semanticAttributes(next.records.get(refKey({id:metaId,version:headVersion(next,metaId)})));
 if(!meta||!draft.expectedVersions.some(x=>x.id===metaId&&x.version===headVersion(state,metaId)))fail('formation requires current meta CAS');
 const nat=n=>Number.isSafeInteger(n)&&n>=0;
 if(!nat(meta.windows)||!nat(meta.waves)||meta.waves>Math.ceil(meta.windows/meta.size.wave)||meta.windows>next.recordVersions.size+next.deletedIds.size+Object.keys(meta.windowFailures??{}).length)fail('invalid formation coverage');
 if(meta.state?.schema!=='che.semantic-ledger/v4')fail('candidate ledger cannot be replayed');
 if(meta.state.window!==meta.size.window||meta.state.wave!==meta.size.wave)fail('inconsistent formation dimensions');
 const changed=new Set(writes.map(r=>r.ref.id)),active=[];
 for(const r of writes){const a=semanticAttributes(r),gen=a.key==='meta'?0:semanticGen(state,subject,scope,a.key,epoch);
  if((a.epoch??0)!==epoch||(a.gen??0)!==gen||r.subjectId!==subject||a.size.window!==meta.size.window||a.size.wave!==meta.size.wave)fail('noncurrent semantic record identity or dimensions');
  if(a.key!=='meta'&&a.index>=(a.granularity==='win'?meta.windows:meta.waves))fail('orphan semantic record outside formation coverage');
 }
 for(const [id,versions] of next.recordVersions){if(next.deletedIds.has(id))continue;const r=next.records.get(refKey({id,version:versions.at(-1)})),a=semanticAttributes(r);if(!a||r.subjectId!==subject||r.scope.memoryScopeId!==scope||(a.epoch??0)!==epoch||a.key==='meta'||a.index>=(a.granularity==='win'?meta.windows:meta.waves)||id!==semanticId(subject,scope,a.key,{epoch,gen:semanticGen(next,subject,scope,a.key,epoch)}))continue;
  if(a.granularity==='evo'&&(a.evolved.provisionalEnd??((a.index+1)*meta.size.wave-1))!==Math.min(meta.windows-1,(a.index+1)*meta.size.wave-1))continue;
  active.push({id,a,r});
 }
 const seen=new Map(),typed=new Map(),allRows=[],counters={objects:'nextObj',links:'nextLink',states:'nextState'},prefixes={objects:'o',links:'l',states:'s'};
 for(const {id,a,r} of active)for(const [field,items] of Object.entries(a.items??{})){
  if(!SL_BASE.includes(field)&&changed.has(id))fail('unknown semantic item collection');
  for(const x of items){allRows.push({id,field,x});if(changed.has(id)){
    if(!nat(x.window)||x.window!==(a.granularity==='win'?a.index:a.evolved.provisionalEnd??((a.index+1)*meta.size.wave-1))||!x.quoteSpan||!Number.isSafeInteger(x.quoteTurn))fail('invalid semantic item ownership or evidence');
    if(field==='objects'&&!['fact','note','event','intent','transfer'].includes(x.kind))fail('unknown knowledge object kind');
    if(field==='links'&&(typeof x.from!=='string'||typeof x.to!=='string'||typeof x.rel!=='string'))fail('invalid knowledge relation');
    if(field==='states'&&typeof x.target!=='string')fail('invalid knowledge state target');
   }
   if(prefixes[field]){if(typeof x.id!=='string'||!new RegExp('^'+prefixes[field]+'[1-9][0-9]*$').test(x.id))fail('invalid semantic item identity');const prev=seen.get(x.id);if(prev)fail('duplicate semantic item identity');seen.set(x.id,id);typed.set(x.id,{field,x,r});
    if(!Number.isSafeInteger(meta.state[counters[field]])||Number(x.id.slice(1))>=meta.state[counters[field]])fail('invalid semantic identity counter');}
  }
 }
 if(meta.pendingPasses!==undefined&&(!nat(meta.pendingPasses)||meta.pendingPasses>PENDING_REF_PASSES))fail('invalid pending reference budget');
 const mayReform=meta.pendingPasses>0||active.filter(x=>x.a.granularity==='win').length<meta.windows;
 const priorRows=new Map();
 const rawIdentities=new Map(),baseCounts=new Map(),quoteCounts=new Map();
 for(const [id,target] of typed){if(target.field!=='objects')continue;const q=target.x.quoteSpan,source=q&&target.r.sourceRefs[q.sourceIndex];if(!source)continue;
  const parts=[target.x.kind,[scope,source.sourceId,source.sourceVersion,q.role,q.start,q.end],q.hash],base=JSON.stringify([...parts,...['role','from','to','amount'].map(f=>target.x[f]??null)]),quote=JSON.stringify(parts);rawIdentities.set(id,{base,quote});baseCounts.set(base,(baseCounts.get(base)??0)+1);quoteCounts.set(quote,(quoteCounts.get(quote)??0)+1);}
 for(const {id} of active){const prior=semanticAttributes(state.records.get(refKey({id,version:headVersion(state,id)})));for(const [field,items] of Object.entries(prior?.items??{}))for(const x of items)if(typeof x.id==='string')priorRows.set(x.id,{field,x});}
 // Check the complete candidate head graph before projection filters any row.
 // A missing object may be retained only as a previously committed, typed
 // reformation reference. A newly fabricated refKey cannot grant that exception.
 for(const {field,x} of allRows){
  for(const [name,kind,required] of semanticReferenceFields[field]??[]){
   const target=x[name];if(target==null&&!required)continue;
   const validId=typeof target==='string'&&new RegExp('^'+prefixes[kind]+'[1-9][0-9]*$').test(target);
   const unresolved=kind==='objects'&&typeof target==='string'&&/^unresolved:[a-f0-9]{64}$/.test(target);
   if(!validId&&!unresolved)fail('invalid typed semantic reference '+field+'.'+name+' (expected '+kind+')');
   const actual=typed.get(target),prior=priorRows.get(x.id),old=prior?.field===field?prior.x[name]:null,key=x.refKeys?.[target];
   const priorKey=typeof old==='string'?prior.x.refKeys?.[old]:undefined;
   if(actual){
    if(actual.field!==kind)fail('invalid typed semantic reference '+field+'.'+name+' (expected '+kind+')');
    if(key!==undefined){
     const k=parseIdentity(key),identity=rawIdentities.get(target);
     const exact=identity&&k&&k.base===identity.base&&k.count===baseCounts.get(identity.base)&&k.quoteCount===quoteCounts.get(identity.quote);
     if(kind!=='objects'||!k||!exact&&!(old===target&&priorKey===key))fail('semantic reference identity does not match target '+field+'.'+name);
    }
    continue;
   }
   if(!(mayReform&&kind==='objects'&&parseIdentity(key)!==null&&typeof old==='string'&&priorKey===key&&(old===target||target==='unresolved:'+hash(key))))fail('dangling semantic item reference '+field+'.'+name);
  }
  if(field==='objects'&&x.viaState!=null){const via=typed.get(x.viaState)?.x;if(x.versionOf==null||via?.target!==x.versionOf)fail('revision state target does not match predecessor');}
 }
 // Revision cycles and inverse order must not be hidden by a filtered read.
 const graph=revisionGraph(allRows.filter(r=>r.field==='objects').map(r=>r.x));
 if(graph.issues.some(i=>i.kind!=='dangling_revision_parent'))fail('invalid semantic revision graph');
}

// Semantic transaction boundary. FileStore remains domain-agnostic: this host hook
// runs after its ordinary per-record validation, before persistence under its writer.
// Candidate state overlays only touched record heads; live state is never mutated.
// [V6 ARCH-NOTE] 在底层串行 planApply 中比较当前及候选语义状态；禁止直接伪造依赖版本，不能把逻辑检查等同于文件哈希。
export function semanticTransactionGuard(store,opts,{draft,execution}){
 const rows=draft.recordChanges.filter(r=>r.payload?.class===SEMANTIC_CLASS||r.payload?.class===CONTROL_CLASS&&['semantic_topic','semantic_identity','semantic_organization'].includes(r.payload.attributes?.kind));
 if(!rows.length)return;
 const controls=rows.filter(r=>r.payload.class===CONTROL_CLASS);
 if(controls.length&&(controls.length!==1||draft.recordChanges.length!==1||draft.relationChanges.length))throw Error('semantic transaction: control operation requires an isolated transaction');
 if(controls.some(r=>r.payload.attributes.cut!==store.state.sequence))throw Error('semantic transaction: stale control snapshot');
 if(rows.some(r=>r.scope.memoryScopeId!==execution.authorizedScope.memoryScopeId))throw Error('semantic transaction: one authorized scope required');
 const state=store.state,shadow=Object.create(store),next={...state,sequence:state.sequence+1,records:new Map(state.records),recordVersions:new Map(state.recordVersions),referentClassRefs:state.referentClassRefs&&new Map([...state.referentClassRefs].map(([k,v])=>[k,new Set(v)]))};
 // Validate all semantically relevant sources, including future-dated test histories.
 let time=Date.now();for(const b of state.sources.values()){const at=Date.parse(b.occurredAt??b.receivedAt);if(Number.isFinite(at))time=Math.max(time,at);}
 for(const r of rows){const at=Date.parse(r.payload.attributes?.at);if(Number.isFinite(at))time=Math.max(time,at);}
 const params={now:new Date(time).toISOString(),timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]};
 const before=readNativeSemantic(store,execution,params);
 for(const r of draft.recordChanges){putStateRecord(next,{...r,commitSequence:next.sequence});next.recordVersions.set(r.ref.id,[...(next.recordVersions.get(r.ref.id)??[]),r.ref.version]);}
 Object.defineProperty(shadow,'_state',{value:next,writable:false});
 validateSemanticHeads(state,next,draft,execution,rows);
 const after=readNativeSemantic(shadow,execution,params);
 if(after.status==='needs_reform'&&before.status!=='needs_reform')throw Error('semantic transaction: candidate ledger cannot be replayed');
 assertProjectionTransition(before,after);
 for(const r of rows){const e=controlEntry(r);if(!e)continue;
  const observation={...params,now:e.at},prior=readNativeSemantic(store,execution,observation),applied=readNativeSemantic(shadow,execution,observation);
  const kind=e.kind==='semantic_topic'?'topic':e.kind==='semantic_identity'?'identity':'organization';
  const op=kind==='organization'&&inferenceTypes.has(e.operation.type)?Object.fromEntries(Object.entries(e.operation).filter(([k])=>!['dependencySchema','dependencyVersion','revises'].includes(k))):e.operation;
  const {objects,affected,...expected}=prepareCognitiveChange(prior,kind,op,e.eventId,{modelTopic:kind==='topic'&&e.reason==='Dreaming evidence-bound organization'});
  if(stable(expected.operation)!==stable(e.operation))throw Error('semantic transaction: forged or stale inference dependency stamp');
  if(stable(expected.memberRefs)!==stable(e.memberRefs)||stable(expected.dependencies)!==stable(e.dependencies)||stable(expected.reviewBasis)!==stable(e.reviewBasis)||stable([...new Set(affected.flatMap(k=>prior.evidenceOf(objects.get(k))).map(sourceIdentity))].sort())!==stable([...new Set(e.sourceRefs.map(sourceIdentity))].sort()))throw Error('semantic transaction: invalid control identity binding or evidence');
  assertProjectionTransition(prior,applied,e.eventId);
 }
}

// Administrative semantic changes use the SAME ledger fold as actual persistence.
// FileStore supplies only a generic manifest hook. The host owns domain validation.
// [V6 ARCH-NOTE] 语义维护允许保留明确待恢复引用；比较维护前后投影，不能因物理维护误改认知。
export function semanticMaintenanceGuard(store,opts,{change,execution}){
 const state=store.state,scope=execution.authorizedScope.memoryScopeId;
 if((change.deletions??[]).some(d=>d.scopeIds.some(s=>s!==scope)))throw Error('semantic maintenance: one authorized scope required');
 const shadow=Object.create(store),next={...state};
 for(const key of ['policies','deletedIds','deletions','physicalSources','membership','bodies','expiredBodies','retentionRequests','commitIndex'])next[key]=new Map(state[key]);
 next.deleted=new Set(state.deleted);next.sources=new Map(state.sources);
 for(const d of change.deletions??[])for(const key of d.sourceKeys??[]){const b=next.sources.get(key);if(b)next.sources.set(key,{...b});}
 for(const r of change.retentionPurges??[]){const old=next.retentionRequests.get(r.requestId);if(old)next.retentionRequests.set(r.requestId,{...old,refs:[...old.refs]});}
 let time=Date.now();for(const b of state.sources.values()){const t=Date.parse(b.occurredAt??b.receivedAt);if(Number.isFinite(t))time=Math.max(time,t);}
 const params={now:new Date(time).toISOString(),timeZone:opts?.timeZone,selfNames:opts?.selfNames??[]};
 const before=readNativeSemantic(store,execution,params);
 applyCommit(next,{...change,sequence:state.sequence+1,committedAt:params.now},new Map());
 Object.defineProperty(shadow,'_state',{value:next});const after=readNativeSemantic(shadow,execution,params);
 if(after.status==='needs_reform'&&before.status!=='needs_reform')throw Error('semantic maintenance: candidate ledger cannot be replayed');
 assertProjectionTransition(before,after);
 // Original history cleanup must never tombstone independent derived records.
 for(const d of change.deletions??[])if(d.mode==='original_history')for(const id of d.recordIds){const r=state.records.get(refKey({id,version:headVersion(state,id)}));if(r?.payload?.kind!=='source')throw Error('semantic maintenance: original cleanup removed derived record');}
 const signature=r=>stable([r.status,r.rawView.objects,r.view.objects,r.view.links,r.view.states,r.view.aliases,r.view.possibleAliases,r.view.accounts,r.view.entities,r.view.topics??[],r.view.groups??[],r.view.experiences??[],r.view.noteBranches??[],r.view.noteVersions??[],r.view.relationCandidates??[],r.view.identityCandidates??[],r.view.reviewCatalog??[]]);
 const expected=signature(after);
 return ()=>{const actual=readNativeSemantic(store,execution,params);if(signature(actual)!==expected)throw Error('semantic maintenance: barrier and physical rewrite disagree');};
}
