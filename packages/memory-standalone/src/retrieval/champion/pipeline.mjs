import {bindDeliveryLine,sourceIdentity} from '../../cognition/source-evidence.mjs';
// [V6 ARCH-NOTE] Champion 的共享算法运行时，createChampionRuntime(callHost) 接收宿主 RPC，暴露 prepare/retrieve 等协议。
// 产品 product.mjs 注入授权快照/模型/向量/重排，Benchmark unified_bridge.mjs 注入 Python Gateway；共享算法不等于完整运行环境等价。
// 保持 turn 编号（1-based）与数组索引（0-based）的映射，预算、追加查询、知识增强和充分性判断须联查最终交付。
import {semanticCatalogue,prioritizeCatalogue,scoreCatalogue,situationKeysOf,catalogueProjection,aggregateCatalogueHits} from './semantic-catalog.mjs';
import {projectOrganization} from '../../cognition/organization.mjs';
import {OrganizationReplay} from '../../cognition/organization-replay.mjs';
import {experienceCandidates,experienceViews,groupCandidates,boundedOrganizationSections} from '../../cognition/experience-recall.mjs';
import {projectIdentities,projectIdentityCandidates} from '../../cognition/semantic-identities.mjs';
import {DeepExploration,searchWindows} from '../deep-exploration.mjs';
import {SUFFICIENCY_PROMPT,parseSufficiency} from '../../cognition/evidence-sufficiency.mjs';
import {rankIntentions,obsoleteDate} from '../../cognition/prospective-state.mjs';
import {DEMAND_CONTRACT,DEMAND_CONTRACT_V2,semanticDemand,augmentDemand,semanticScope,semanticClaims,semanticCollection} from './demand_contract.mjs';
// Unified CHE-Memory Lite 2.2 Bridge (1+2+3 Fusion).
// Runs the real Node.js CHE-Memory-Lite plugin core (pure-file authoritative ledger,
// general Chinese calendar due_anchor, structured-r4 state/slot tracking, BM25,
// optional Ajv schema validation) while routing ALL model calls (embed/rerank/chat)
// back through the Python host's official bench22 Gateway via stdin/stdout JSON-RPC.
//
// Zero persona/suite/item_id awareness — 100% general-purpose.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultProfile, writeProfile, loadProfile } from '../../profile.mjs';
import {createModelDreaming,parseMemoryJson} from '../../model-dreaming.mjs';
import { captureSource } from '../../capture.mjs';
import { canonicalSourceId } from '../../../../memory-filestore/src/trust.mjs';
import {buildReminderRegex} from '../../cognition/retriever.mjs';
import {occurrenceKey,actionableOccurrences} from '../../cognition/presentation.mjs';
import {parseTemporal,civilDay,dueDateCandidates,dateMatches} from '../../cognition/temporal-parser.mjs';
import {schemaBackend,validateWithBackend} from '../../runtime/schema-backend.mjs';
import {slotSignals} from '../../cognition/structured-r4.mjs';
import {associationText} from '../due-association-v51.mjs';
import {timestamp,sharedStrong} from '../query-context.mjs';
import {gapSeeds,rankRelated} from '../association.mjs';
import {chooseDates} from '../attention-budget.mjs';
import {eventHint,rankEventAnchors,roundRobinNeeds,sceneQuery,visibleWorking} from '../../cognition/scene-activation.mjs';
import {VisibleLexical,fuseChannels,collectionCandidates,relationHint,stateQuery} from '../retrieval-v53.mjs';
import {previewTurn} from '../preview-v53.mjs';
import {ClaimIndex} from '../claim-index.mjs';
import {recoverEvidenceGaps} from '../evidence-gaps.mjs';
import {demandBudget,allocateDemand,memoryDemand} from '../../cognition/memory-demand.mjs';
import {identityCodec} from '../identity-codec.mjs';
import {intentionWindow,rankObjectCatalog,catalogPage,objectRepresentations} from '../../cognition/object-recall.mjs';
import {semanticObjectRecall} from './object_vectors.mjs';
import {quantityOperands,recoverCalculation} from './quantity_proof.mjs';
import {featureDigest} from '../../runtime/feature-registry.mjs';
import {CONTRACT as B,CONTRACT_SHA256,validateConfig,resolveQuery,EvidenceGraph,AttentionAllocator,sealCandidates,exactDate,validateDecision,sanitizeDecision,fallbackDecision,deliveryPlan,activatableDate,compileSelector} from './cognition_v54.mjs';
import {TieredDreamEngine} from '../../cognition/tiered-dream.mjs';
import {SemanticLedger,SEMANTIC_WINDOW,SEMANTIC_WAVE} from '../../cognition/semantic-ledger.mjs';
import {RetrievalWorkspace,querySnapshotKey} from '../../retrieval/workspace.mjs';
import {visibleTopics} from '../../cognition/topics.mjs';
import {buildKnowledgeIndex,renderKnowledgePack} from '../../cognition/knowledge-access.mjs';
import {createHash as semanticHash} from 'node:crypto';
import {hubRows,isCollectionQuery} from '../../cognition/encyclopedia.mjs';

// [V6 ARCH-NOTE] 共享算法工厂，不创建完整产品实例；宿主 RPC 负责外部服务与真实证据上下文。
export function createChampionRuntime(callHost,{openSession}={}){
const reminderRegex=buildReminderRegex();
let config;
let preparedRequest=null,requestSequence=0;
let workingRows=[],workingOffer=null;
let visibleLexical,claimIndex;
let organizationTag='',lastOrganizationCount=0,lastOrganizationTime=-Infinity;
let tieredDream=null;
let semanticLedger=null,knowledgeIndex=null,knowledgeVersion='';
// F2-C3: the object partition of the RetrievalWorkspace survives across requests (rebuilt only on a new ledger version / prefix).
let workspaceCache={};
// F3-C3 (W8): the formation-purpose workspace keeps its own prefix-synced lexical / claim indexes (a window never ranks on
// turns after its own end) and object-partition cache across form calls.
let formationLexical=null,formationClaims=null,formationWsCache={};
// Similarity floor for semantic-ledger vector entry: default 0.55, calibratable per embedding model through
// CHE_SEMANTIC_VECTOR_FLOOR (0..1); the semantic diagnostic logs the top scores so the floor can be checked.
const SEMANTIC_VECTOR_FLOOR_DEFAULT=0.55;
let semanticVectorFloor=SEMANTIC_VECTOR_FLOOR_DEFAULT;
// F1-C2: the former constants are registry keys (config.features, resolved host-side and validated in validateConfig):
//   knowledge.formationMaxTokens (2048; CHE_SEMANTIC_MAX_TOKENS still overrides), retrieval.recentReserve (4),
//   retrieval.followupRounds (1), retrieval.sufficiency, the optional lanes and the knowledge.* gates.
const feature=k=>{const v=config?.features?.[k];if(v===undefined)throw Error('unresolved feature '+k);return v;};
const COLLECTION_VECTOR_HITS=40;
// Eval only (F1-C3 identity checks): CHE_SEMANTIC_VIEW_DIGEST=1 adds the sha256 of the question's visible view to the diagnostic.
const VIEW_DIGEST=process.env.CHE_SEMANTIC_VIEW_DIGEST==='1';
// Eval only (F4-C1 mechanism checks): CHE_SEMANTIC_VIEW_DUMP=<dir> writes the question's ledger coverage (with rejection
// examples) and the visible objects / links to <dir>/<tag>.json. Never set in runs.
const VIEW_DUMP=process.env.CHE_SEMANTIC_VIEW_DUMP||'';
function envNumber(name,fallback,{min,max,integer=false}){const raw=process.env[name];if(raw===undefined||raw==='')return fallback;const v=Number(raw);if(!Number.isFinite(v)||v<min||v>max||(integer&&!Number.isSafeInteger(v)))throw Error(`${name} must be a number in ${min}..${max}`);return v;}
let histTemporal=[];
let tailTemporal=[];
const DECISION_SCHEMA={type:'object',additionalProperties:false,required:['selected','activate','relations'],properties:{selected:{type:'array',maxItems:B.selected,uniqueItems:true,items:{type:'integer'}},activate:{type:'array',maxItems:B.due,uniqueItems:true,items:{type:'array',minItems:2,maxItems:2,items:{type:'integer'}}},relations:{type:'array',maxItems:B.relationLimit,uniqueItems:true,items:{type:'array',minItems:3,maxItems:4}}}};

let root;
let snapshotOnly=false,snapshotProject=null,snapshotTopics=[],snapshotIdentities=[],snapshotOrganization=[],snapshotActivity={},organizationReplay=new OrganizationReplay();
let opened;
let profile;
let histTurns = [];        // permanent history prefix ingested into Node file store
let histTexts = [];        // formatted turn text for history turns
let histMs = [];           // parsed timestamps (ms) for history turns
let histSignals = [];      // structured-r4 signals per history turn (state/slot/negation)
let tailTurns = [];        // ephemeral tail turns (after begin_tail); truncated in O(1) on rewind
let tailActive = false;
let catalog = new Map();
let userSource=turn=>({sourceId:canonicalSourceId({...profile.source,sourceKey:`history/${turn}/user`}),sourceVersion:'v1'});

function fmtTurnText(t) {
  const head = `[第${t.turn}轮 ${t.time || ''}]`;
  return `${head}\n用户：${t.user ?? ''}\n助手：${t.assistant ?? ''}`;
}

function parseJsonObj(text) {
 try {const obj=JSON.parse(String(text??'').trim());return obj&&typeof obj==='object'&&!Array.isArray(obj)?obj:null;}catch{return null;}
}

let pendingCaptures = [];
const INGEST_BATCH_SIZE = 100;
async function flushPendingCaptures() {
  if (!opened || !pendingCaptures.length) return;
  const items = pendingCaptures;
  pendingCaptures = [];
  if (typeof opened.session.ingestBatch === 'function') {
    for (let i = 0; i < items.length; i += INGEST_BATCH_SIZE) {
      const chunk = items.slice(i, i + INGEST_BATCH_SIZE);
      const prepared = chunk.map(ev => {
        const { request, ingress, scopeId } = captureSource(profile, opened.auth, opened.store, ev);
        return { input: request, ingress, scopeId };
      });
      await opened.session.ingestBatch(prepared, { defer: true });
    }
    return;
  }
  for (const ev of items) {
    await opened.session.capture(ev, { defer: true });
  }
}

async function closeSession() {
  if(snapshotOnly)throw Error("snapshot runtime cannot close host storage");
  pendingCaptures = [];
  if (opened) {
    try { await opened.session.close(); } catch { /* ignore */ }
    opened = undefined;
  }
  if (root) {
    try { await rm(root, { recursive: true, force: true }); } catch { /* ignore */ }
    root = undefined;
  }
}

async function init(raw=config) {
  if(typeof openSession!=='function')throw Error('benchmark session factory required');
  preparedRequest=null;workingRows=[];workingOffer=null;
  config=validateConfig(raw);
  if(feature('retrieval.rawRag')&&['organize','objectvectors','objectaudit','semanticdemand','valuedream','tiereddream','encyclopedia','arithmetic'].some(k=>config[k]))throw Error('B0 raw RAG conflicts with additional knowledge/demand/arithmetic flags');
  await closeSession();
  root = await mkdtemp(path.join(os.tmpdir(), 'che-unified-22-'));
  profile = defaultProfile({preset:null,  instanceId: 'bench22-unified', subjectId: 'bench-subject' });
  profile.summaryCache = 'lazy';
  profile.dreamingPolicy={valueDriven:config.valuedream};
  profile.ruleFallback = false;
  profile.retrievalRanking = {
    stateCandidates: true,
    longTextIndex: true,
    expandAdjacent: false,
  };
  const file = path.join(root, 'profile.json');
  await writeProfile(file, profile);
  organizationTag='';lastOrganizationCount=0;lastOrganizationTime=-Infinity;organizationReplay=new OrganizationReplay();
  const dreamingProcessor=config.organize?createModelDreaming(async ({messages,validate,max_tokens})=>validate(parseMemoryJson(await callHost('organize',{messages,max_tokens,tag:organizationTag}))),{objectAudit:config.objectaudit}):undefined;
  pendingCaptures = [];
  opened = await openSession(await loadProfile(file), { dreamingEnabled: config.organize, dreamingProcessor });
  histTurns = [];
  histTexts = [];
  histMs = [];
  histSignals = [];
  tailTurns = [];
  tailActive = false;
  catalog = new Map();
  histTemporal=[];tailTemporal=[];
  visibleLexical=new VisibleLexical(root);claimIndex=new ClaimIndex(root);
  const tdAudit=process.env.CHE_TIERED_SEMANTIC_AUDIT??'0';if(!['0','1'].includes(tdAudit))throw Error('CHE_TIERED_SEMANTIC_AUDIT must be 0 or 1');
  tieredDream=config.tiereddream?new TieredDreamEngine({semanticAudit:tdAudit==='1'}):null;
  // V6: single-pass semantic formation replaces TieredDream when `semantic` is on (mutually exclusive by contract).
  semanticVectorFloor=envNumber('CHE_SEMANTIC_VECTOR_FLOOR',SEMANTIC_VECTOR_FLOOR_DEFAULT,{min:0,max:1});
  const formationTokens=envNumber('CHE_SEMANTIC_MAX_TOKENS',feature('knowledge.formationMaxTokens'),{min:256,max:8192,integer:true});
  // R6-11: transport retries are absorbed host-side and terminal outcomes are memoised (identical for every shard),
  // so the ledger commits a failure at once (maxTransportAttempts 1): no shard-dependent retry-on-next-sync state.
  // knowledge.evolution=false: the per-wave evolution step lists no objects (the product's mapping, tiered-ledger.mjs).
  workspaceCache={};formationLexical=null;formationClaims=null;formationWsCache={};
  // F1-audit CF3: terminal outcomes are memoised host-side (identical on every retry and shard), so a later pass can never
  // succeed where this one failed: no pass-counted retry (maxFormationAttempts 1). A failed window is committed once, the
  // same way under ingest and inline timing however many passes each makes (the pre-F1 behaviour).
  semanticLedger=config.semantic?new SemanticLedger({maxTokens:formationTokens,maxTransportAttempts:1,maxFormationAttempts:1,...(feature('knowledge.evolution')?{}:{evolveNew:0,evolveRelated:0})}):null;knowledgeIndex=null;knowledgeVersion='';
  // F1-C3: with knowledge.formationTiming=ingest the host calls `form` every formationBatch history turns (one full wave
  // of windows), before begin_tail and before each retrieve; retrieve then only reads the view.
  return {schemaBackend,version:B.version,contractSha256:CONTRACT_SHA256,config,formationBatch:SEMANTIC_WINDOW*SEMANTIC_WAVE};
}

async function ingest(turn) {
  workingOffer=null;
  if (!opened) throw new Error('not initialized');
  preparedRequest=null;
  const expectedTurn = histTurns.length + tailTurns.length + 1;
  if (!Number.isInteger(turn.turn) || turn.turn !== expectedTurn) {
    throw new Error(`non-contiguous turn: got ${turn.turn}, expected ${expectedTurn}`);
  }
  const normTime = typeof turn.time === 'string' ? turn.time.trim().replace(' ', 'T') : '';
  const at=timestamp(turn.time);
  const validTime=Number.isFinite(at);
  if (tailActive) {
    tailTurns.push(turn);
    tailTemporal.push(validTime?parseTemporal(turn.user,civilDay(at),{reminderRegex}):[]);
    return { count: expectedTurn, inTail: true };
  }
  if(validTime)for (const [role, speakerId] of [['user', 'bench-subject'], ['assistant', 'assistant']]) {
    const text = turn[role];
    if (typeof text !== 'string' || !text.length) continue;
    const key = `history/${turn.turn}/${role}`;
    pendingCaptures.push({ key, text, speakerId, occurredAt: new Date(at).toISOString(), timeZone: 'Asia/Shanghai' });
    if (pendingCaptures.length >= INGEST_BATCH_SIZE) {
      await flushPendingCaptures();
    }
    catalog.set(
      JSON.stringify([canonicalSourceId({ ...profile.source, sourceKey: key }), 'v1']),
      { turn: turn.turn, role, time: new Date(at).toISOString(), scopeId: 'main' },
    );
  }
  const idx = histTurns.length;
  histTurns.push(turn);
  histTexts.push(fmtTurnText(turn));
  histMs.push(at);
  histTemporal.push(validTime?parseTemporal(turn.user,civilDay(at),{reminderRegex}):[]);
  try {
    const sigs = slotSignals(String(turn.user ?? ''));
    histSignals.push(sigs.filter(s => s.key && s.attribute !== null));
  } catch {
    histSignals.push([]);
  }
  return { count: idx + 1, inTail: false };
}

function beginTail() {
  preparedRequest=null;workingRows=[];workingOffer=null;
  if(tailActive)throw Error('tail already active');
  tailActive = true;
  return { count: histTurns.length + tailTurns.length, histCount: histTurns.length };
}

async function rewind(token) {
  await flushPendingCaptures();
  preparedRequest=null;workingRows=[];workingOffer=null;
  const total = histTurns.length + tailTurns.length;
  if (!Number.isInteger(token) || token < 0 || token > total) {
    throw new Error(`invalid rewind token ${token} (total=${total})`);
  }
  // Fast O(1) path: rewinding tail turns (standard natural benchmark path)
  if (token >= histTurns.length) {
    tailTurns = tailTurns.slice(0, token - histTurns.length);
    tailTemporal=tailTemporal.slice(0,tailTurns.length);
    if (tailTurns.length === 0) tailActive = false;
    if (tieredDream) tieredDream.rewind(token);
    if (semanticLedger) semanticLedger.rewind(token);
    return { count: token, fastRewind: true };
  }
  // Slow fallback: rewinding into permanent history prefix (rare / unit tests)
  const keep = histTurns.slice(0, token);
  await init();
  for (const t of keep) await ingest(t);
  return { count: token, fastRewind: false };
}

// ---- R5-E: the semantic view is the single state authority for every date lane ----
// The view owns closure: per object `closed` (closedHow/closedBy) and `superseded`. The bridge never re-derives state
// from status strings. A moved date (`dueSuperseded` on the object or on its intent account) kills only the turns
// that stated the old date; when the view gives no turn for an old date, the object's originating quote turn is it.
const UNREAL_NATURE=new Set(['guess','joke','hypothetical','猜测','玩笑','假设']);
function windowTurns(c){const a=c?.firstTurn,b=c?.lastTurn;return Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&a>=1&&b>=a&&b-a<4096?Array.from({length:b-a+1},(_,j)=>a+j):[];}
const entryTurns=e=>e&&typeof e==='object'?[e.turn,e.quoteTurn,...(Array.isArray(e.turns)?e.turns:[])].filter(Number.isSafeInteger):[];
const viewDead=o=>o?.closed===true||o?.superseded===true;
function movedDateTurns(o){const ds=Array.isArray(o?.dueSuperseded)?o.dueSuperseded:[];if(!ds.length)return [];const ts=ds.flatMap(entryTurns);return ts.length?ts:[o.quoteTurn].filter(Number.isSafeInteger);}
function movedByObject(view){
 const moved=new Map(),add=(id,ts)=>{if(typeof id!=='string'||!ts.length)return;const s=moved.get(id)??new Set();for(const t of ts)s.add(t);moved.set(id,s);};
 for(const o of view?.objects??[])add(o?.id,movedDateTurns(o));
 for(const a of view?.accounts??[]){if(a?.kind!=='intent')continue;const ts=movedDateTurns(a);if(!ts.length)continue;const ids=(Array.isArray(a.members)&&a.members.length?a.members:[a.id]).map(m=>typeof m==='string'?m:m?.id);for(const id of ids)add(id,ts);}
 return moved;
}
/** Turns whose every citing non-fact object is closed, superseded, moved away from the date that turn stated, or (R7-C3)
 *  a non-current member of a cluster whose current member carries a different date (the view's `dateLive:false`
 *  when it publishes it). One live object citing a turn keeps that turn's dates alive. */
const effectiveDueOf=o=>('prospectiveDate' in o)?o.prospectiveDate:(o.kind==='intent'?(o.effectiveDue??o.due??null):(o.forwardDate??o.effectiveTime??o.eventTime??null));
const datedKind=o=>o.kind==='intent'||(o.kind==='event'&&(o.effectiveStatus==='planned'||o.status==='planned'||o.nature==='plan'));
function staleMembers(view){
 // R9-C2: the view owns "current date per cluster" (A publishes per-member `dateLive`/`dueTurn`). A member is stale
 // only when the view says so (dateLive:false) or it is itself closed/superseded (handled by viewDead). A dateless
 // re-mention never makes a dated member stale. Compatibility until the view publishes `dateLive`: a member is stale
 // only when its cluster's representative states a DIFFERENT, non-null date (a dated reschedule written as 同一).
 const objs=(view?.objects??[]).filter(Boolean);
 const stale=new Set();
 if(objs.some(o=>'dateLive' in o)){for(const o of objs)if(o.dateLive===false&&Number.isSafeInteger(o.dueTurn)&&!(o.turns??[]).includes(o.dueTurn))stale.add(o.id);return stale;}
 const ownDate=o=>o.kind==='intent'?(o.effectiveDue??o.due??null):(o.forwardDate??o.effectiveTime??o.eventTime??null);
 const rep=new Map();for(const o of objs)if(o.representative===true&&typeof o.cluster==='string')rep.set(o.cluster,o);
 for(const o of objs){
  if(!datedKind(o)||o.representative!==false||typeof o.cluster!=='string'||ownDate(o)===null)continue;
  const r=rep.get(o.cluster);if(!r||r.id===o.id||viewDead(r))continue;
  const rd=ownDate(r);if(rd!==null&&rd!==ownDate(o))stale.add(o.id);
 }
 return stale;
}
function ledgerClosedTurns(view){
 const moved=movedByObject(view),stale=staleMembers(view),open=new Set(),closed=new Set();
 for(const o of view?.objects??[]){if(!o||o.kind==='fact')continue;const old=moved.get(o.id)??new Set(),dead=viewDead(o)||stale.has(o.id);
  for(const t of o.turns??[])if(Number.isSafeInteger(t))(dead||old.has(t)?closed:open).add(t);}
 return new Set([...closed].filter(t=>!open.has(t)));
}
/** Open intents and planned events whose effective due (the view's, after reschedules) is today. R7-C3: only the
 *  representative/current member counts, and the turn is that member's own turn (`dueTurn` when the view gives it,
 *  else its quote turn) — never the cluster head's original turn. Accounts contribute only through `dueTurn`. */
/** Situation keys of the (visible) view: view.situations as an array of {key}/strings, a Map or an object keyed by text. */
function ledgerDueItems(view,day){
 // R11-C1: one item per open cluster (intent account, intent or planned-event cluster) whose cluster due date is today;
 // restatements bound to the same cluster are the same item (pre-merged), so they never become separate D rows.
 // R13-C1: ranked by COMMITMENT, not row kind: tier 0 = tied to a money/item account or transfer; then promises/plans
 // involving another named person (another person's own commitment before the user's plan with company); last the
 // user's own plans and planned events. Within a tier the newest date-bearing turn first (exact dates are put first by the
 // bridge's cap). No recency cut: the due limit caps later.
 // R12-C2: the view's unverified annotations (possiblyDone/Cancelled/Moved, fulfilledBy) ride on the item summary so the
 // selector can DEFER/SUPPRESS; a possiblyMoved date that is today makes the item a candidate on its evidence turn.
 const stale=staleMembers(view),byId=new Map((view?.objects??[]).filter(Boolean).map(o=>[o.id,o]));
 const note=o=>{if(!o)return '';const m=o.possiblyMoved;return o.possiblyDone||(Array.isArray(o.fulfilledBy)&&o.fulfilledBy.length)?'（可能已完成，未核实）':o.possiblyCancelled?'（可能已取消，未核实）':m?`（可能已改期至${m.dateText||m.date||'?'}，未核实）`:'';};
 // R12-D4: the summary names its subject ("知遥还用户200元", not "还用户200元").
 const withSubject=o=>{const t=String(o?.text??'').slice(0,80),subj=String(o?.subject??'').trim();return subj&&subj!=='用户'&&!t.includes(subj)?`${subj}${t}`:t;};
 const moneyIds=new Set([...(view?.accounts??[]).filter(a=>a&&a.kind!=='intent').map(a=>a.id),...(view?.objects??[]).filter(o=>o?.kind==='transfer').map(o=>o.id)]);
 // The user is 用户. knowledge.selfNameDominance (bench workaround, default off in every preset since F1-C6: it misfires
 // when a spouse is discussed more than the user): the view entity with at least twice the objects of any other and at
 // least 30 counts as the user too. The structural fix is the ledger's selfNames / AKA-用户 normalisation (F1-A11).
 const ents=[...(view?.entities??[])].filter(e=>e&&typeof e.name==='string').sort((x,y)=>(y.objectIds?.length??0)-(x.objectIds?.length??0));
 const selfNames=new Set(['用户']);if(feature('knowledge.selfNameDominance')&&ents[0]&&ents[0].name!=='用户'&&(ents[0].objectIds?.length??0)>=30&&(ents[0].objectIds?.length??0)>=2*(ents[1]?.objectIds?.length??0))selfNames.add(ents[0].name);
 const isSelf=n=>typeof n==='string'&&selfNames.has(n.trim());
 const other=n=>typeof n==='string'&&!!n.trim()&&!selfNames.has(n.trim());
 const participantOther=head=>(head?.participants??[]).some(x=>other(typeof x==='string'?x:x?.entity));
 // tier 0 money/item; tier 1 another person's commitment (subject or counterparty is someone else); tier 2 the user's
 // plan with another person (participants); tier 3 the user's own plans and planned events.
 const tierOf=(head,acct)=>(acct&&(acct.creditor||acct.debtor||acct.item||(acct.related??[]).some(id=>moneyIds.has(id))))?0:(other(head?.subject)||other(acct?.counterparty))?1:participantOther(head)?2:3;
 const cands=[];const cand=(key,turn,summary,tier,quote,dueText,extra={})=>{if(Number.isSafeInteger(turn))cands.push({key:String(key),turn,summary:String(summary??'').slice(0,100),tier,quote:String(quote??'').slice(0,80),dueText:typeof dueText==='string'?dueText:null,...extra});};
 // Intent accounts due today. R13-C3: a reminder is an intent whose subject is the user (F1-C6: the same self test as the
 // tiers) AND that is linked (related 属于/比喻) to another due promise or to that promise's money/item account; it folds
 // into that promise only if the promise is itself an item today, otherwise it stays its own item.
 const dueAccts=(view?.accounts??[]).filter(a=>a?.kind==='intent'&&a.open===true&&a.due===day);
 const hostOf=new Map();
 for(const a of dueAccts){
  if(!isSelf(byId.get(a.id)?.subject))continue;
  const rel=new Set(a.related??[]);
  const hosts=dueAccts.filter(b=>b!==a&&other(byId.get(b.id)?.subject)&&(rel.has(b.id)||(b.related??[]).includes(a.id)||[...rel].some(id=>moneyIds.has(id)&&(b.related??[]).includes(id))));
  if(hosts.length)hostOf.set(a.id,hosts.sort((x,y)=>(y.dueTurn??0)-(x.dueTurn??0))[0].id);
 }
 for(const a of dueAccts){const head=byId.get(a.id);cand(a.id,Number.isSafeInteger(a.dueTurn)?a.dueTurn:null,withSubject(head??{text:a.item??a.quote})+note(head),tierOf(head,a),a.quote,a.dueText,{acct:a.id,...(hostOf.has(a.id)?{host:hostOf.get(a.id)}:{})});}
 for(const o of view?.objects??[]){
  if(!o||viewDead(o)||stale.has(o.id)||UNREAL_NATURE.has(o.nature)||o.outcome==='unknown')continue;
  if(('dateLive' in o)?o.dateLive!==true:(('representative' in o)&&o.representative!==true))continue;
  if(!datedKind(o))continue;
  const acct=typeof o.account==='string'?(view.accounts??[]).find(x=>x.id===o.account):null;
  const tier=tierOf(o,acct);
  if(effectiveDueOf(o)===day)cand(o.cluster??o.id,Number.isSafeInteger(o.dueTurn)?o.dueTurn:o.quoteTurn,withSubject(o)+note(o),tier,o.quote,o.dueText??o.timeText,acct?{acct:acct.id}:{});
  else if(o.possiblyMoved?.date===day)cand(`${o.cluster??o.id}:moved`,o.possiblyMoved.turn,withSubject(o)+'（可能改期到今天，未核实）',tier,o.quote,o.possiblyMoved.dateText);
 }
 // One item per KEY, inserted in commitment order (F1-C7: no longer one per turn, so two promises stated in one turn both
 // survive). Items that share their date-bearing turn become ONE candidate row (the turn is the evidence unit): best
 // tier, summaries joined ("小周还用户100元；阿梅还用户50元"); the same account restated, or the same text, is one item.
 const items=new Map();
 const insert=c=>{if(items.has(c.key))return false;items.set(c.key,c);return true;};
 const order=[...cands].sort((x,y)=>x.tier-y.tier||y.turn-x.turn);
 const folded=[];
 for(const c of order){if(c.host){folded.push(c);continue;}insert(c);}
 for(const c of folded){if(items.has(c.host)){items.set(c.key,{...c,turn:null,merged:c.host});continue;}insert(c);}  // host absent: its own item
 const byTurn=new Map();
 for(const it of [...items.values()].filter(it=>Number.isSafeInteger(it.turn)).sort((x,y)=>x.tier-y.tier||y.turn-x.turn)){
  const g=byTurn.get(it.turn);
  if(!g){byTurn.set(it.turn,{...it,keys:[it.key],accts:new Set(it.acct?[it.acct]:[]),parts:[it.summary]});continue;}
  g.keys.push(it.key);
  if((it.acct&&g.accts.has(it.acct))||g.parts.includes(it.summary))continue;
  if(it.acct)g.accts.add(it.acct);g.parts.push(it.summary);
 }
 return [...byTurn.values()].map(({accts,parts,...g})=>({...g,summary:parts.join('；').slice(0,200)})).sort((x,y)=>x.tier-y.tier||y.turn-x.turn);
}
function ledgerDueTurns(view,day){const items=ledgerDueItems(view,day);for(const it of items){ledgerDueSummary.set(it.turn,it.summary);ledgerDueTier.set(it.turn,it.tier);ledgerDueDate.set(it.turn,day);if(it.dueText)ledgerDueText.set(it.turn,it.dueText);}return items.map(it=>it.turn);}
const ledgerDueTier=new Map(),ledgerDueText=new Map(),ledgerDueDate=new Map();
// Summaries of today's ledger due items by their date-bearing turn (filled by ledgerDueTurns for the current request).
const ledgerDueSummary=new Map();

// ---- R8-C2: date ranges stated by the question, resolved deterministically (no model call) ----
// Single dates and the parser's own windows (周末 -> rangeEnd) come from parseTemporal; whole-period phrases the
// parser leaves unresolved (这周/上个月/今年/从九月到现在/最近一周) are resolved here from the question day.
// A bare "今天/今晚/今早" (greetings, small talk about today) is not a date lookup.
const TODAY_ONLY=new Set(['今天','今日','今晚','今早']);
const CN_MONTH={一:1,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,十一:11,十二:12};
const isoDay=ms=>new Date(ms).toISOString().slice(0,10);
const dayMs=d=>Date.parse(d+'T00:00:00Z');
const addDays=(d,n)=>isoDay(dayMs(d)+n*86400000);
const monthEnd=(y,m)=>isoDay(Date.UTC(y,m,0));
const pad=n=>String(n).padStart(2,'0');
function questionDateRanges(raw,day){
 const out=[];const add=(from,to,text=null)=>{if(typeof from==='string'&&typeof to==='string'&&from<=to&&!out.some(x=>x.from===from&&x.to===to))out.push({from,to,...(text?{text}:{})});};
 const q=String(raw??'');
 try{for(const r of parseTemporal(q,day)){if(!r.targetDate||r.invalid||r.referenceAmbiguous||r.contextOnly||r.negated||TODAY_ONLY.has(r.rawText))continue;add(r.targetDate,typeof r.rangeEnd==='string'&&r.rangeEnd>r.targetDate?r.rangeEnd:r.targetDate,r.rawText);}}catch{}
 const y=Number(day.slice(0,4)),m=Number(day.slice(5,7)),mon=addDays(day,-((new Date(dayMs(day)).getUTCDay()+6)%7));
 {const mt=q.match(/(这|本)(周|个?星期|个?礼拜)(?![一二三四五六日天末1-7])/u);if(mt)add(mon,addDays(mon,6),mt[0]);}
 {const mt=q.match(/上上(周|个?星期|个?礼拜)(?![一二三四五六日天末1-7])/u);if(mt)add(addDays(mon,-14),addDays(mon,-8),mt[0]);}
 {const mt=q.match(/下下(周|个?星期|个?礼拜)(?![一二三四五六日天末1-7])/u);if(mt)add(addDays(mon,14),addDays(mon,20),mt[0]);}
 {const mt=q.match(/(?<![上下])上(周|个?星期|个?礼拜)(?![一二三四五六日天末1-7])/u);if(mt)add(addDays(mon,-7),addDays(mon,-1),mt[0]);}
 {const mt=q.match(/(?<![上下])下(周|个?星期|个?礼拜)(?![一二三四五六日天末1-7])/u);if(mt)add(addDays(mon,7),addDays(mon,13),mt[0]);}
 {const mt=q.match(/(这个|本)月/u);if(mt)add(`${y}-${pad(m)}-01`,monthEnd(y,m),mt[0]);}
 const shiftMonth=(k,text)=>{const t=(y*12+(m-1))+k,yy=Math.floor(t/12),mm=t%12+1;add(`${yy}-${pad(mm)}-01`,monthEnd(yy,mm),text);};
 {const mt=q.match(/上上个?月/u);if(mt)shiftMonth(-2,mt[0]);}
 {const mt=q.match(/下下个?月/u);if(mt)shiftMonth(2,mt[0]);}
 {const mt=q.match(/(?<![上下])上个?月/u);if(mt)shiftMonth(-1,mt[0]);}
 {const mt=q.match(/(?<![上下])下个?月/u);if(mt)shiftMonth(1,mt[0]);}
 {const mt=q.match(/今年/u);if(mt)add(`${y}-01-01`,`${y}-12-31`,mt[0]);}
 {const mt=q.match(/去年/u);if(mt)add(`${y-1}-01-01`,`${y-1}-12-31`,mt[0]);}
 {const mt=q.match(/(最近|近|过去|这)(一|1)?(周|个?星期)|最近(七|7)天/u);if(mt&&!/(这|本)(周|个?星期)/u.test(q))add(addDays(day,-6),day,mt[0]);}
 {const mt=q.match(/(最近|近|过去)(一|1)个?月/u);if(mt)add(addDays(day,-29),day,mt[0]);}
 const since=q.match(/(?:从|自)?\s*(十[一二]?|[一二三四五六七八九]|1[0-2]|[1-9])\s*月份?\s*(?:以来|到现在|至今|到今天|起到现在|开始到现在|到目前)/u);
 if(since){const mm=CN_MONTH[since[1]]??Number(since[1]);if(mm>=1&&mm<=12){const sy=mm>m?y-1:y;add(`${sy}-${pad(mm)}-01`,day,since[0].trim());}}
 return out.slice(0,4);
}
// R7-C1 tri-state due gate: `activate` (= MENTION, unchanged wire field), `defer` and `suppress` are lists of D ids for
// the verified due candidates. The codec resolves D ids; recoverDecision validates them against the sealed snapshot.
/** The one formation call (F1-C3): the inline path (retrieve, formationTiming=inline) and the `form` op share it.
 *  Truncated formation responses come back as {content, finish_reason:'length'} (memoised host-side, so every shard
 *  sees the same text); the ledger commits their complete lines. Failed/empty calls still raise. */
/** F3-C3 (W8): ledger discovery from a formation-purpose RetrievalWorkspace (FD3: listed candidates only). Prefix contract:
 *  the workspace for a call ranks only turns up to the end of the window the call is for (max anchor turn), and its object
 *  partition holds only the allowed objects (earlier waves), indexed with the names known at their window end, so no
 *  later turn or object enters any BM25 statistic. Host vectors are not used: they are not available identically at
 *  ingest and at query time, and formation must not depend on timing. */
let discoveryTiming=null;  // per sync: {calls, ms, maxMs} of the formation discovery calls (diagnostics)
function formationDiscover(eligible){
 return async(mode,input={})=>{
  const t0=performance.now();try{
  const anchors=(input.anchorTurns??[]).filter(Number.isSafeInteger);
  const bound=anchors.length?Math.max(...anchors):histTurns.length;
  const prefix=new Set([...eligible].filter(i=>(histTurns[i]?.turn??Infinity)<=bound));
  const allowed=input.allowedObjectIds instanceof Set?input.allowedObjectIds:new Set();
  // The allowed objects' last formation window bounds the partition's view (raw ledger objects carry their window).
  const W=SEMANTIC_WINDOW;let maxWindow=-1;for(const o of semanticLedger.objects())if(allowed.has(o.id)&&Number.isSafeInteger(o.window)&&o.window>maxWindow)maxWindow=o.window;
  const windowEnd=(maxWindow+1)*W,view=semanticLedger.view({visible:t=>Number.isInteger(t)&&t<=windowEnd});
  const ids=[...allowed].sort();
  const ledger={view:{objects:view.objects.filter(o=>allowed.has(o.id)),entities:view.entities},version:'allow:'+semanticHash('sha256').update(ids.join(',')).digest('hex').slice(0,16)+':'+windowEnd,visibleWindows:windowEnd};
  if(!formationLexical)formationLexical=new VisibleLexical(root);
  if(!formationClaims)formationClaims=new ClaimIndex(root);
  const ws=new RetrievalWorkspace({turns:histTurns,times:histMs,eligible:prefix,temporal:histTemporal,signals:histSignals,ledger,purpose:mode==='evolution'?'evolution':'formation',root,cache:formationWsCache,
   lexical:formationLexical,claims:formationClaims,snapshotKey:querySnapshotKey({turns:histTurns,eligible:prefix,visibleWindows:windowEnd,day:null})});
  // Bounded query cost (a formation pass makes one call per window): the window texts are searched as up to 2 joined
  // chunks of <= 300 characters and the association uses the window's last 3 anchor turns (deterministic, same for every
  // timing); the ledger's own tiers stay as they are.
  const joined=(input.texts??[]).map(t=>String(t??'')).join(String.fromCharCode(10)),chunks=[];for(let k=0;k<joined.length&&chunks.length<2;k+=300)chunks.push(joined.slice(k,k+300));
  return await ws.discover(mode,{...input,texts:chunks,anchorTurns:[...new Set(anchors)].sort((a,b)=>a-b).slice(-3)});
  }finally{if(discoveryTiming){const ms=performance.now()-t0;discoveryTiming.calls++;discoveryTiming.ms+=ms;discoveryTiming.maxMs=Math.max(discoveryTiming.maxMs,ms);}}
 };
}
async function ledgerSync(eligible,tag){discoveryTiming={calls:0,ms:0,maxMs:0};const out=await semanticLedger.sync({histTurns,eligible,discover:formationDiscover(eligible),temporal:new Map(histTurns.map((t,i)=>[t.turn,histTemporal[i]])),features:config.features,callModel:({messages,max_tokens,tag:mTag})=>callHost('tiered_dream',{messages,max_tokens,tag:mTag,allow_truncated:true}),callModelBatch:({requests,concurrency})=>callHost('tiered_dream_batch',{requests,concurrency,allow_truncated:true}),tag});if(out&&discoveryTiming.calls)out.discoveryTiming={calls:discoveryTiming.calls,ms:Math.round(discoveryTiming.ms),maxMs:Math.round(discoveryTiming.maxMs)};if(feature('knowledge.autonomousOrganization')&&!snapshotOnly&&eligible.size){
 const visible=n=>eligible.has(n-1),cut=semanticLedger.visibleWindows(visible)*semanticLedger.opts.window;
 if(cut>0){try{out.organization=await organizationReplay.runHistory(semanticLedger,{visible:n=>n<=cut&&visible(n),cut,evidence:n=>[userSource(n)],nowAt:n=>histTurns[n-1]?.time,dayAt:n=>civilDay(timestamp(histTurns[n-1]?.time)),tag:tag+'#organization',callModel:p=>callHost('tiered_dream',{...p,allow_truncated:true})});}catch(e){out.organization={status:'retryable',reason:String(e.message).slice(0,160)};}}
 }return out;}
/** F1-C3 `form`: form every ready window of the permanent history (every datable history turn is eligible; a window
 *  reaching past the last turn stays pending). Prefix visibility (ledger.visibleWindows / view({visible})) makes each
 *  question see exactly the windows an inline formation from its visible turns would have formed. */
async function form(req={}){
 if(!opened)throw Error('not initialized');
 if(!config.semantic||!semanticLedger)return {status:'disabled'};
 const eligible=new Set(histTurns.map((_,i)=>i).filter(i=>Number.isFinite(histMs[i])));
 const tag=typeof req.tag==='string'&&req.tag?req.tag:'form';
 // A formation failure never fails the host's ingest / retrieve (as inline: the question then sees fewer formed windows).
 let sync;try{sync=await ledgerSync(eligible,tag);}catch(e){return {status:'failed',error:String(e?.message??e).slice(0,160),coverage:semanticLedger.coverage().size};}
 return {status:'ok',histTurns:histTurns.length,...(sync?.discovery?{discovery:sync.discovery}:{}),...(sync?.discoveryTiming?{discoveryTiming:sync.discoveryTiming}:{}),windows:sync?.windows??0,committed:sync?.committed??0,failed:sync?.failed??0,pending:sync?.pending??0,calls:sync?.calls??0,coverage:semanticLedger.coverage().size};
}
function decodeDecision(codec,raw){const d=codec.decode(raw);if(!d)return d;const dates=x=>Array.isArray(x)?(codec.decode({activate:x})?.activate??[]):[];return {...d,defer:dates(raw.defer),suppress:dates(raw.suppress)};}
// One production pipeline, no A1/A2/A3 branching. Every channel admits nodes into the same graph.
class RequestInputError extends Error {constructor(message){super(message);this.code='INVALID_REQUEST';}}
function prepareRequest(req){
 workingOffer=null;
 const {question,now,cutoff,poolLimit=B.pool}=req;
 preparedRequest=null;
 if(typeof question!=='string'||!question.trim()||!Number.isInteger(poolLimit)||poolLimit<1||poolLimit>B.pool)throw new RequestInputError('invalid query/pool');
 if(cutoff!==histTurns.length+tailTurns.length)throw new RequestInputError('cutoff mismatch');
 const at=timestamp(now);if(!Number.isFinite(at))throw new RequestInputError('invalid query time');const day=civilDay(at);
 const eligible=new Set(histTurns.map((_,i)=>i).filter(i=>Number.isFinite(histMs[i])&&histMs[i]<=at));
 const tail=tailTurns.filter(t=>Number.isFinite(timestamp(t.time))&&timestamp(t.time)<=at);
 const order=[...eligible].sort((a,b)=>histMs[b]-histMs[a]||b-a);
 const query=resolveQuery(question,tail,now,order.slice(0,6).reverse().map(i=>histTurns[i]));
 const token=++requestSequence;
 preparedRequest={token,now,at,day,eligible,tail,order,query,poolLimit};
 return {token,day,query,historyIndices:[...eligible],tailTurns:tail.map(t=>t.turn)};
}
// Only the prepared, single-use request may proceed to the model-facing pipeline.
// Mutation or a subsequent prepare invalidates the old request.
async function retrieve(req){
  await flushPendingCaptures();
 const {token,vecTop=[],tag=''}=req;
 if(!preparedRequest||token!==preparedRequest.token)throw Error('stale or missing prepared request');
 const {now,at,day,eligible,tail,order,poolLimit}=preparedRequest;let query=preparedRequest.query;
 let working=config.xactivation&&tailActive&&tail.length?visibleWorking(workingRows,eligible):[];
 let retainedWorking=new Set();
 workingOffer=null;
 preparedRequest=null;
 if(!Array.isArray(vecTop)||vecTop.some(i=>!Number.isInteger(i)||!eligible.has(i)))throw Error('vector candidate outside prepared visibility');
 // B0: vector order + one rerank. No demand, claims, working evidence, calendar or model selection.
 if(feature('retrieval.rawRag')){
   const pool=[...new Set(vecTop)].slice(0,poolLimit);let ranked=pool,ranking=[],rerankFallback=false;
   if(pool.length)try{
     const rr=await callHost('rerank',{query:query.raw,docs:pool.map(i=>previewTurn(histTurns[i],query.raw,900)),tag:tag+'#b0_rr'});
     if(!Array.isArray(rr)||rr.length!==pool.length||new Set(rr.map(x=>x?.index)).size!==pool.length||rr.some(x=>!x||!Number.isInteger(x.index)||x.index<0||x.index>=pool.length||!Number.isFinite(x.relevance_score)))throw Error('invalid rerank');
     ranking=[...rr].sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index);ranked=ranking.map(x=>pool[x.index]);
   }catch{rerankFallback=true;}
   const selected=ranked.slice(0,B.selected).map(i=>histTurns[i].turn),tailIds=tail.map(t=>t.turn),poolIds=pool.map(i=>histTurns[i].turn);
   const decision={selected,activate:[],relations:[],usage:[]};
   const plan={version:B.decisionPlanVersion,day,selected:selected.map(turn=>({turn,dates:[]})),contextTurns:tailIds,activate:[],relations:[],proofs:{},mode:'fallback',fallbackHints:[]};
   return {selectedTurns:[...selected].sort((a,b)=>a-b),selectionPriority:selected,poolTurns:poolIds,tailTurns:tailIds,dueTurns:[],activatedTurns:[],stateTurns:[],candCount:pool.length,decision,deliveryPlan:plan,temporal:{},association:{active:false,related:[],replaced:[],candidateTurns:poolIds},schemaBackend,v52:{version:B.version,mode:'raw-rag',query,featureDigest:featureDigest(config.features),candidateTurns:poolIds,selectedTurns:selected,curationAttempts:0,rerankFallback,vectorTurns:poolIds,rerank:ranking.map(r=>({turn:histTurns[pool[r.index]].turn,score:r.relevance_score})),knowledgeFeedback:{},filteredHistory:histTurns.length-eligible.size,filteredTail:tailTurns.length-tail.length}};
 }

 let demandDiagnostic={status:'disabled'};
 // Semantic mode: che.memory.demand/v2 also states the collection scope and asserted premises (claims).
 const demandContract=config.semantic?DEMAND_CONTRACT_V2:DEMAND_CONTRACT;let demandScope=null,demandClaims=[];
 if(config.semanticdemand&&eligible.size){try{const out=await callHost('demand',{messages:[{role:'system',content:demandContract.system},{role:'user',content:JSON.stringify({question:query.raw,current_conversation:tail.slice(-4).map(t=>({user:String(t.user??'').slice(0,600),assistant:String(t.assistant??'').slice(0,600)})),...(config.xactivation?{working_evidence:working.map(w=>({turn:histTurns[w.idx].turn,mode:w.mode,text:previewTurn(histTurns[w.idx],query.raw,600)}))}:{})})}],tag:tag+'#demand',max_tokens:demandContract.maxTokens});const parsed=parseJsonObj(out);if(!parsed||!Array.isArray(parsed.needs))throw Error('invalid demand');const needs=semanticDemand(parsed);if(config.semantic){demandScope=semanticScope(parsed);demandClaims=semanticClaims(parsed);}if(config.xactivation&&Array.isArray(parsed.retain_working)){const ids=new Set(parsed.retain_working.filter(Number.isInteger));working=working.filter(w=>ids.has(w.idx+1));retainedWorking=new Set(working.map(w=>w.idx));}query=augmentDemand(query,needs);demandDiagnostic={status:'completed',version:demandContract.version,needs,...(config.semantic?{scope:demandScope,claims:demandClaims}:{})};}catch(e){demandScope=null;demandClaims=[];demandDiagnostic={status:'fallback',version:demandContract.version,error:String(e?.name??'error')};}}
 // F2-C3 retrieval.collectionDecision=single: ONE "is this a collection question" decision per request — the LLM demand
 // when it completed (a collection need or a stated scope), otherwise the memoryDemand regex — passed to every consumer
 // (collection lane, knowledge access + vector hit cap, encyclopedia hub, sufficiency). legacy: the pre-F2 judgments.
 const collectionMode=feature('retrieval.collectionDecision');
 // F3-CC2: the LLM demand can only ADD the collection reading (lanes only add candidates; recall-safe): collection = LLM
 // vote OR the memoryDemand regex vote; both votes are recorded. A failed demand call has no LLM vote.
 const regexVote=!!memoryDemand(query.raw,query.expanded??'').collection,llmVote=demandDiagnostic.status==='completed'?semanticCollection(query.semanticNeeds,demandScope):null;
 const collectionDecision=collectionMode==='single'?{collection:regexVote||llmVote===true,source:llmVote&&regexVote?'demand+regex':llmVote?'demand':regexVote?'regex':'none',votes:{demand:llmVote,regex:regexVote}}:{collection:null,source:'legacy'};
 const isCollection=legacy=>collectionDecision.collection??legacy;
 const graph=new EvidenceGraph(histTurns,eligible),allocator=new AttentionAllocator(graph,query,{...config,exactDates:feature('delivery.promptSet')!=='baseline'});
 const turnIds=ids=>ids.map(i=>histTurns[i].turn);
 visibleLexical.sync(histTurns,eligible);claimIndex.sync(histTurns,eligible);
 // F2-C3: ONE RetrievalWorkspace per request over the synced shared indexes. Every lexical / claim search of this request
 // goes through it (memoised: the same query is searched once however many lanes ask; results are identical), and the
 // anchor vectors use the host's query-time matrix through it.
 const ws=new RetrievalWorkspace({turns:histTurns,times:histMs,eligible,temporal:histTemporal,signals:histSignals,purpose:'query',root,cache:workspaceCache,lexical:visibleLexical,claims:claimIndex,synced:true,
  vectors:{scoreTurns:anchors=>callHost('associate_vectors_v52',{anchors,eligible:[...eligible]})},snapshotKey:querySnapshotKey({turns:histTurns,eligible,visibleWindows:null,day,features:featureDigest(config.features)})});
 const claims=ws.claimIndex;
 const demand=query.demand;let attention=demandBudget(demand,B);
 const bmRows=ws.searchTurns(query.raw,poolLimit),bm=bmRows.map(r=>r.idx),vec=[...new Set(vecTop.filter(i=>eligible.has(i)))].slice(0,poolLimit);
 const scene=config.xactivation?sceneQuery(query.raw,tail):null;
 const ctx=(scene||query.expanded)?ws.searchTurns(scene||query.expanded,poolLimit).map(r=>r.idx):[];
 const intent=query.intent?ws.searchTurns(query.intent,poolLimit).map(r=>r.idx):[];
 // F1-C4: with xactivation the need lanes (needSearch below) replace this lexical lane, so it is computed only without it.
 let semanticLane=config.xactivation?[]:[...new Set((query.semanticNeeds??[]).flatMap(n=>ws.searchTurns(n.query,12).map(r=>r.idx)))].slice(0,12);
 let needLanes=[],needDiagnostics=[];
 async function needSearch(needs,explorer=null,windows=new Map()){
  const qs=needs.map(n=>n.query);let vs={};
  if(qs.length&&!explorer)try{vs=await callHost('need_vectors',{queries:qs,eligible:[...eligible],tag:tag+'#needvec'})??{};}catch{}
  const plans=[];
  for(const [j,n] of needs.entries()){
   const window=windows.get(n.query);const visible=i=>eligible.has(i)&&(!window||(civilDay(histMs[i])>=window.from&&civilDay(histMs[i])<=window.to));
   let lex,vec;
   if(explorer){
    // Narrow before ranking, not after the global top-K; already examined evidence cannot consume all slots.
    const subset=new Set([...eligible].filter(i=>visible(i)&&!explorer.visited.has(i)));
    const narrowed=new VisibleLexical(root);narrowed.sync(histTurns,subset);lex=narrowed.search(n.query,12).map(r=>r.idx);
    let hits={};if(subset.size)try{hits=await callHost('need_vectors',{queries:[n.query],eligible:[...subset],tag:tag+'#needvec'+j})??{};}catch{}
    vec=(Array.isArray(hits[0])?hits[0]:[]).filter(i=>Number.isInteger(i)&&subset.has(i)).slice(0,12);
   }else{lex=ws.searchTurns(n.query,12).map(r=>r.idx).filter(visible).slice(0,12);vec=(Array.isArray(vs[j])?vs[j]:[]).filter(i=>Number.isInteger(i)&&visible(i)).slice(0,12);}
   plans.push({n,j,lex,vec,fused:fuseChannels(vec,lex,[],[],Math.min(12,poolLimit)).pool});
  }
  // R6-13: the per-need reranks are independent: one host RPC runs them concurrently (bounded) and returns them
  // in request order, so the result equals issuing them one by one (same calls, same tags, same order of use).
  const reqs=plans.filter(p=>p.fused.length).map(p=>({query:p.n.query,docs:p.fused.map(i=>previewTurn(histTurns[i],p.n.query,900)),tag:tag+'#needrr'+p.j}));
  let rrs=[];if(reqs.length)try{const out=await callHost('rerank_many',{requests:reqs});if(Array.isArray(out)&&out.length===reqs.length)rrs=out;}catch{}
  const result=[];let k=0;for(const {n,lex,vec,fused} of plans){
   let ordered=fused,reranked=false;
   if(fused.length){const item=rrs[k++];const rr=item?.ok?item.result:null;if(Array.isArray(rr)&&rr.length===fused.length&&new Set(rr.map(x=>x?.index)).size===fused.length&&rr.every(x=>Number.isInteger(x.index)&&x.index>=0&&x.index<fused.length&&Number.isFinite(x.relevance_score))){ordered=[...rr].sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index).map(r=>fused[r.index]);reranked=true;}}
   result.push(explorer?explorer.rank({query:n.query,lex,vector:vec,reranked:reranked?ordered:[],window:windows.get(n.query)??null}):ordered.slice(0,4));needDiagnostics.push({need:n.kind,query:n.query,lexical:turnIds(lex),vector:turnIds(vec),ranked:turnIds(ordered)});
  }return result;
 }
 if(config.xactivation){needLanes=await needSearch(query.semanticNeeds??[]);semanticLane=roundRobinNeeds(needLanes,6);}
 const slots=stateQuery(query.ranking,histSignals,eligible,12,histMs);
 const claimLanes=feature('retrieval.claimLanes');
 const claimRows=claimLanes?claims.search(query.ranking,12):[];const claimLane=claimRows.filter(r=>r.matchedStrong>=2).map(r=>r.idx);
 // Optional long-term organization uses only the permanent visible prefix. Derived
 // summaries are search hints, not facts in the final evidence compiler.
 let organization={status:'disabled',turns:[]},organized=[],objectGroups=[];
 if(config.organize&&eligible.size===histTurns.length&&eligible.size&&at>=lastOrganizationTime){
   try{
     organizationTag=tag+'#dream';
     if(lastOrganizationCount!==histTurns.length){lastOrganizationTime=at;const work=await opened.session.dreaming('main',{maxBatches:1});organization.status=work.status;if(work.status==='completed'||work.status==='idle')lastOrganizationCount=histTurns.length;lastOrganizationTime=at;}
     else organization.status='unchanged';
     const recalled=await opened.session.retrieve({question:query.ranking,now:new Date(at).toISOString(),sourceCatalog:catalog,visibility:{allowedScopes:new Set(['main']),visibleUntil:histTurns.length,now:new Date(at).toISOString(),recentTurns:new Set()},programmatic:true,semantic:false,level:'L1',maxBytes:24000,candidatesLimit:16,rerank:false});
     organized=[...new Set((recalled.materials??[]).filter(x=>['dreaming','mental_model'].includes(x.kind)).flatMap(x=>x.sources??[]).map(x=>x.turn-1).filter(i=>eligible.has(i)))].slice(0,8);
     const objectOptions={now:new Date(at).toISOString(),throughSequence:opened.store.state.sequence,sourceCatalog:catalog,visibility:{allowedScopes:new Set(['main']),visibleUntil:histTurns.length,now:new Date(at).toISOString()}};
     // One visibility-checked catalog for lexical ranking, vector views and
     // pending intentions. Do not rebuild/rank every page from the Ledger.
     const snapshot=await opened.session.recallObjectSnapshot(objectOptions);
     const viewsByObject=new Map(snapshot.objects.map(o=>[o.id,objectRepresentations(o)]));
     const objects=catalogPage(rankObjectCatalog(snapshot.objects,query.ranking,{viewsByObject}),{limit:8,cut:snapshot.coverage.throughSequence,query:query.ranking});
     if(config.objectvectors){
       try{const ordered=[...snapshot.objects].sort((a,b)=>b.current.sequence-a.current.sequence||a.id.localeCompare(b.id));
         const result=await semanticObjectRecall({lexical:objects.objects,maxViews:config.objectVectorBudget,snapshot:{...snapshot,objects:ordered},viewsByObject,scoreBatch:views=>callHost('object_vectors',{views:views.map(({id,text})=>({id,text})),tag:tag+'#objects'}),limit:8});
         objects.objects=result.objects;organization.semantic=result.coverage;
       }catch(e){organization.semantic={status:'fallback',error:String(e?.name??'error')};}
     }
     if(demand.followup||!demand.direct){const pending=rankObjectCatalog(snapshot.objects.filter(o=>intentionWindow(o,{day,now:new Date(at).toISOString()}).eligible),'',{viewsByObject,onlyPending:true}).slice(0,4);objects.objects=[...new Map([...objects.objects,...pending].map(o=>[o.id,o])).values()].slice(0,12);}
     objectGroups=objects.objects.map(o=>({id:o.id,kind:o.current.kind,status:o.current.status,statusAuthority:'model_hypothesis',revisionConflict:o.revisionConflict,identityUncertain:o.identityUncertain,claimConflict:o.claimConflict,identityGroup:o.identityGroup,identityDisposition:o.identityDisposition,versions:o.versions.length,prospective:intentionWindow(o,{day,now:new Date(at).toISOString()}).eligible,turns:[...new Set((o.evidenceSourceRefs??o.versions.flatMap(v=>v.sourceRefs)).map(r=>catalog.get(JSON.stringify([r.sourceId,r.sourceVersion]))?.turn-1).filter(i=>eligible.has(i)))]})).filter(o=>o.turns.length);
     organized=[...new Set([...organized,...objectGroups.flatMap(o=>o.turns)])].slice(0,12);
     organization.objects=objectGroups.map(o=>({...o,turns:turnIds(o.turns)}));organization.coverage={...objects.coverage,returnedObjects:objectGroups.length,semanticCompleteness:'unknown'};
     organization.turns=turnIds(organized);
   }catch(e){objectGroups=[];organization.status='failed';organization.error=String(e?.code??e?.name??'error');}
 }else if(config.organize)organization.status='visibility_guard';
 let earlyTieredDiag=null,earlyDreamTurns=[],intentions=[],dreamVectorTurns=[],encyclopediaTurns=[],hubCollection=null,encyclopediaDiag={status:'disabled'};
 if(config.xactivation&&tieredDream){try{earlyTieredDiag=await tieredDream.sync({histTurns,histMs,eligible,currentDay:day,callModel:({messages,max_tokens,tag:mTag})=>callHost('tiered_dream',{messages,max_tokens,tag:mTag}),callModelBatch:({requests,concurrency})=>callHost('tiered_dream_batch',{requests,concurrency}),tag});
  const hints=[query.ranking,...(query.semanticNeeds??[]).map(n=>n.query)].filter(Boolean);
  const lanes=hints.map(q=>{const x=tieredDream.recall({question:q,rankingQuery:q,currentDay:day,histTurns,eligible});return [...new Set([...x.daily,...x.archive].flatMap(e=>e.turns??[]))].map(t=>t-1).filter(i=>eligible.has(i)).slice(0,4);});earlyDreamTurns=roundRobinNeeds(lanes,4);
  intentions=tieredDream.intentions({histTurns,eligible,currentDay:day});
  // Living encyclopedia: derived from the same verified atoms; 2-hop entity/hub association and
  // the collection bypass (all atoms of the hub the question enumerates). No model call.
  if(config.encyclopedia){try{const ency=tieredDream.encyclopedia({histTurns,eligible,currentDay:day});
   encyclopediaTurns=[...new Set(ency.associate([query.raw,scene].filter(Boolean).join('\n'),{limit:6}).map(x=>x.atom.quoteTurn-1))].filter(i=>eligible.has(i)).slice(0,4);
   if(isCollection(demand.collection||isCollectionQuery(query.raw)))hubCollection=ency.collect(query.raw,{limit:12});
   encyclopediaDiag={status:'ok',atoms:ency.size,entities:ency.entities.size,assocTurns:turnIds(encyclopediaTurns),hubs:hubCollection?.hubs??[],hubRows:hubCollection?.rows.length??0};
  }catch(e){encyclopediaTurns=[];hubCollection=null;encyclopediaDiag={status:'failed',error:String(e?.message??e).slice(0,120)};}}
  const views=tieredDream.searchViews({histTurns,eligible,currentDay:day,maxViews:config.objectVectorBudget});const scores=new Map();
  // Host scores a subset when a provider batch fails; one bad batch no longer ends the lane.
  let tdFailures=0;for(let i=0;i<views.length&&tdFailures<2;i+=96){const batch=views.slice(i,i+96);try{const rows=await callHost('tiered_vectors',{query:Array.from(hints.join('\n')).slice(0,1600).join(''),views:batch.map(({id,text})=>({id,text})),tag:tag+'#td_vectors'});const ids=new Map(batch.map(v=>[v.id,v]));if(!Array.isArray(rows)||rows.length>batch.length||new Set(rows.map(r=>r.id)).size!==rows.length||rows.some(r=>!ids.has(r.id)||!Number.isFinite(r.score)||Math.abs(r.score)>1.001))throw Error('invalid tiered vector scores');tdFailures=0;for(const r of rows){const v=ids.get(r.id),prior=scores.get(v.objectId);if(!prior||r.score>prior.score)scores.set(v.objectId,{...v,score:r.score});}}catch{tdFailures++;}}
  dreamVectorTurns=[...new Set([...scores.values()].sort((a,b)=>b.score-a.score).slice(0,6).flatMap(v=>v.turns.map(t=>t-1)).filter(i=>eligible.has(i)))].slice(0,6);
  earlyDreamTurns=roundRobinNeeds([earlyDreamTurns,dreamVectorTurns],6);
 }catch(e){earlyTieredDiag={status:'failed',error:String(e?.message??e).slice(0,120)};}}
 let organizationCoverage=null,semanticDiag={status:'disabled'},knowledgePack=null,semanticProspective=[],semanticClosedTurns=new Set(),semanticDueTurns=[],semanticFormedTurns=new Set(),semanticObjectTurns=new Set();
 let knowledgeVisible=null,semanticSituationHits=[],semanticViewRef=null;  // F3-C1: inputs of the knowledge feedback
 if(config.semantic&&semanticLedger){try{
  // F1-C3: inline formation (the pre-F1 path) only under knowledge.formationTiming=inline; under ingest the host has
  // already called `form`, and retrieve reads the view / coverage only.
  const formationTiming=feature('knowledge.formationTiming');
  const sync=formationTiming==='inline'?await ledgerSync(eligible,tag):null;
  const visibleTurn=t=>Number.isInteger(t)&&eligible.has(t-1);
  const hiddenTurns=[];for(let i=0;i<histTurns.length;i++)if(!eligible.has(i))hiddenTurns.push(histTurns[i].turn);
  const visibleKey=organizationReplay.events.length+':'+semanticLedger.version()+':'+day+':'+histTurns.length+':'+semanticHash('sha256').update(hiddenTurns.join(',')).digest('hex');
  const rawView=semanticLedger.view({visible:visibleTurn,day});
  const identities=snapshotOnly&&(snapshotIdentities.length||snapshotOrganization.length)?projectIdentityCandidates(rawView,snapshotOrganization,projectIdentities(rawView,snapshotIdentities)).identities:null;
  const baseView=identities?.rows.length?semanticLedger.view({visible:visibleTurn,day,identities}):rawView;
  let semanticView=snapshotOnly&&snapshotTopics.length?{...baseView,topics:visibleTopics(baseView,snapshotTopics)}:baseView;
  if(snapshotOnly&&snapshotOrganization.length){const org=projectOrganization(baseView,snapshotOrganization.filter(e=>!['identity_candidate','checkpoint'].includes(e.operation.type)));semanticView={...semanticView,objects:org.objects,links:org.links,groups:org.groups,experiences:org.experiences,relationCandidates:org.relationCandidates};}
  if(snapshotOnly&&snapshotProject)semanticView=snapshotProject(visibleTurn,day).view;
  if(!snapshotOnly&&feature('knowledge.autonomousOrganization'))semanticView=organizationReplay.project(semanticLedger,{visible:visibleTurn,day,cut:semanticLedger.visibleWindows(visibleTurn)*semanticLedger.opts.window,evidence:n=>[userSource(n)]}).view;
  // Coverage counts only windows whose turns are all visible to this question; uncovered turns likewise.
  // R7-C3: coverage follows the view's own prefix rule (ledger.visibleWindows): exactly the windows the view shows.
  const coverage=semanticLedger.coverage(),nVisible=typeof semanticLedger.visibleWindows==='function'?semanticLedger.visibleWindows(visibleTurn):null;
  // F3-CC3: the request's workspace now knows the ledger it reads (version + real visibleWindows) for its QueryContext.
  ws.ledger={view:semanticView,version:semanticLedger.version(),visibleWindows:nVisible};
  ws.snapshotKey=querySnapshotKey({turns:histTurns,eligible,visibleWindows:nVisible,day,version:semanticLedger.version(),features:featureDigest(config.features)});
  const visibleCoverage=new Map([...coverage].filter(([k,c])=>{if(nVisible!==null)return Number(k)<nVisible;const ts=windowTurns(c);return ts.length>0&&ts.every(visibleTurn);}));
  const uncovered=semanticLedger.uncoveredTurns().filter(visibleTurn);
  if(knowledgeVersion!==visibleKey){knowledgeIndex=buildKnowledgeIndex(semanticView,{coverage:visibleCoverage,uncoveredTurns:uncovered});knowledgeVersion=visibleKey;}
  // Semantic entry by meaning: object text + contexts scored against the retrieval query vector
  // through the shared, content-addressed vector index (the retrieval's query embedding is reused).
  // R11-C4 (encyclopedia S5): the visible view's situation keys (view.situations, from 境) are scored in the SAME
  // semantic_vectors call as the object views (content-addressed, the query vector is reused); keys at or above the
  // floor go to access as situationHits.
  let vectorHits=[],situationHits=[],experienceHits=[],groupHits=[],vectorDiag={status:'skipped',views:0,floor:semanticVectorFloor};const vobjs=semanticView.objects.slice(-config.objectVectorBudget);
  const vectorView=snapshotOnly?{...semanticView,situations:(semanticView.situations??[]).filter(s=>{const ids=s.entries??s.members??s.objectIds??s.ids??[];return Array.isArray(ids)&&ids.length&&ids.every(x=>{const o=semanticView.objects.find(o=>o.id===(typeof x==='string'?x:x?.id));return !!o;});})}:semanticView;
  const situationKeys=situationKeysOf(vectorView).slice(0,512);
  // R12 addendum: a collection question (stated by demand v2) receives ALL above-floor vector / situation hits up to a
  // generous bound, so members with no shared rare grams (修收音机) still reach the evidence-based list; others keep 6.
  const hitCap=isCollection(semanticCollection(query.semanticNeeds,demandScope))?COLLECTION_VECTOR_HITS:6;
  const accessOn=feature('knowledge.access');
  const fullCatalogue=feature('knowledge.autonomousOrganization');
  const expViews=fullCatalogue&&feature('knowledge.situations')?experienceViews(semanticView):[];
  const expIds=new Set(expViews.map(x=>x.id));
  if(accessOn&&fullCatalogue){
   const catalogView=catalogueProjection(semanticView);const rows=prioritizeCatalogue(semanticCatalogue(catalogView,{situations:situationKeysOf(catalogView),includeOrganization:true}),query.raw);
   const scored=await scoreCatalogue(rows,{query:Array.from(query.raw).slice(0,1600).join(''),scoreBatch:p=>callHost('semantic_vectors',{...p,tag:tag+'#sl_catalogue'})});
   const {ranked,coverage}=scored,above=kind=>aggregateCatalogueHits(ranked,kind,semanticVectorFloor);
   vectorHits=above('object').slice(0,hitCap).map(r=>({id:r.handle,score:r.score}));
   situationHits=above('situation').slice(0,hitCap).map(r=>({key:r.handle,score:r.score}));
   experienceHits=above('experience').map(r=>({id:r.handle,score:r.score}));groupHits=above('group').map(r=>({id:r.handle,score:r.score}));
   vectorDiag={status:coverage.complete?'ok':coverage.scored?'partial':rows.length?'failed':'skipped',views:coverage.eligible,scored:coverage.scored,hits:vectorHits.length,hitCap,floor:semanticVectorFloor,failures:coverage.unscored,coverage,experienceViews:rows.filter(r=>r.kind==='experience').length,experienceHits:experienceHits.length,groupHits:groupHits.length,situations:{keys:rows.filter(r=>r.kind==='situation').length,hits:situationHits.length}};
  }else if(accessOn&&(vobjs.length||situationKeys.length||expViews.length)){const byHash=new Map(),bySituation=new Map(),views=vobjs.map(o=>{const text=[o.text,...(o.contexts??[])].join('；').slice(0,1000);const id=semanticHash('sha256').update(o.id+'|'+text).digest('hex');byHash.set(id,o.id);return {id,text};});
   for(const key of situationKeys){const text=Array.from(key).slice(0,300).join('');const id=semanticHash('sha256').update('situation|'+text).digest('hex');if(byHash.has(id)||bySituation.has(id))continue;bySituation.set(id,key);views.push({id,text});}
   try{const res=await callHost('semantic_vectors',{query:Array.from(query.raw).slice(0,1600).join(''),views:[...expViews,...views],tag:tag+'#sl_vectors'});const seen=new Set();
    const rows=Array.isArray(res)?res:Array.isArray(res?.rows)?res.rows:[];const failures=Number.isSafeInteger(res?.failures)&&res.failures>0?res.failures:0;
    const ranked=rows.filter(r=>(byHash.has(r?.id)||bySituation.has(r?.id)||expIds.has(r?.id))&&!seen.has(r.id)&&seen.add(r.id)&&Number.isFinite(r.score)&&Math.abs(r.score)<=1.001).sort((x,y)=>y.score-x.score);
    const objRanked=ranked.filter(r=>byHash.has(r.id)),sitRanked=ranked.filter(r=>bySituation.has(r.id));experienceHits=ranked.filter(r=>expIds.has(r.id)&&r.score>=semanticVectorFloor);
    // Similarity floor: weak neighbours are noise that tempts the answer model into unrelated memories.
    vectorHits=objRanked.filter(r=>r.score>=semanticVectorFloor).slice(0,hitCap).map(r=>({id:byHash.get(r.id),score:r.score}));
    situationHits=sitRanked.filter(r=>r.score>=semanticVectorFloor).slice(0,hitCap).map(r=>({key:bySituation.get(r.id),score:Math.round(r.score*1000)/1000}));
    vectorDiag={status:failures?(ranked.length?'partial':'failed'):'ok',views:views.length+expViews.length,experienceViews:expViews.length,experienceHits:experienceHits.length,scored:ranked.length,hits:vectorHits.length,hitCap,floor:semanticVectorFloor,top:objRanked.slice(0,6).map(r=>Math.round(r.score*1000)/1000),failures,situations:{keys:situationKeys.length,hits:situationHits.length,top:sitRanked.slice(0,3).map(r=>Math.round(r.score*1000)/1000)},...(failures&&res?.error?{error:String(res.error).slice(0,160)}:{})};
   }catch(e){vectorHits=[];situationHits=[];vectorDiag={status:'failed',views:views.length,scored:0,hits:0,floor:semanticVectorFloor,top:[],failures:1,error:String(e?.message??e).slice(0,160)};}}
  // Working memory: turns after the last formed window, plus the turns of failed windows and uncovered turns
  // at any position (they are neither formed nor otherwise visible to the knowledge layer).
  // F1-audit CF3: a window the ledger gave up on ('abandoned') is as unformed as a 'failed' one.
  const unformed=c=>c.status==='failed'||c.status==='abandoned';
  let formedThrough=0;for(const c of visibleCoverage.values())if(!unformed(c))formedThrough=Math.max(formedThrough,c.lastTurn??0);
  const gapTurns=new Set(uncovered);for(const c of visibleCoverage.values()){if(unformed(c))for(const t of windowTurns(c))gapTurns.add(t);for(const t of c.droppedTurns??[])if(Number.isSafeInteger(t))gapTurns.add(t);}
  const gapRows=[...gapTurns].filter(t=>t<=formedThrough&&visibleTurn(t)).sort((a,b)=>a-b).slice(-240).map(t=>histTurns[t-1]);
  const tailRows=[...eligible].sort((a,b)=>a-b).map(i=>histTurns[i]).filter(t=>t&&t.turn>formedThrough).slice(-16);
  // R7-C2: turns the ledger has actually formed for this question (visible prefix, non-failed window, not uncovered,
  // not absent). Selector state notes stay on for every other turn (unformed tail, failed/uncovered windows).
  semanticFormedTurns=new Set();{const unc=new Set(uncovered);for(const c of visibleCoverage.values()){if(unformed(c))continue;const absent=new Set([...(c.absent??[]),...(c.droppedTurns??[])]);for(const t of windowTurns(c))if(!unc.has(t)&&!absent.has(t)&&visibleTurn(t))semanticFormedTurns.add(t);}}
  const recentTurns=[...gapRows,...tailRows].filter(Boolean).map(t=>({turn:t.turn,user:t.user,assistant:t.assistant}));
  const needs=(query.semanticNeeds??[]).map(n=>n.query).filter(x=>typeof x==='string'&&x);
  // Query semantics are stated by demand v2 (collection need or scope; claims), never by the memoryDemand regex.
  const collection=isCollection(semanticCollection(query.semanticNeeds,demandScope));
  const questionDates=questionDateRanges(query.raw,day);
  // knowledge.access=false: the ledger still owns closure / due state, but no knowledge pack is built or delivered.
  knowledgeVisible=visibleTurn;semanticSituationHits=situationHits;semanticViewRef=semanticView;
  const pack=accessOn?knowledgeIndex.access({question:query.raw,day,recent:scene??'',needs,recentTurns,protectedRecent:feature('knowledge.recentProtection')?tailRows:[],vectorHits,situationHits,visible:visibleTurn,collection,scope:demandScope,claims:demandClaims,dates:questionDates,exactDateMembers:config.features['knowledge.exactDateMembers']!==false}):{cards:[],conflicts:[],prospective:[]};
  // C20 / R5-E: the view is the single state authority. Date lanes read only o.closed / o.superseded (and moved
  // dates); one open object citing a turn keeps that turn's dates alive.
  semanticClosedTurns=ledgerClosedTurns(semanticView);
  ledgerDueSummary.clear();ledgerDueTier.clear();ledgerDueText.clear();ledgerDueDate.clear();semanticDueTurns=ledgerDueTurns(semanticView,day).filter(visibleTurn);
  semanticObjectTurns=new Set(semanticView.objects.flatMap(o=>o.turns??[]));
  knowledgePack=accessOn?renderKnowledgePack(pack):null;
  if(accessOn&&feature('knowledge.autonomousOrganization')){
   const ex=feature('knowledge.situations')?experienceCandidates(semanticView,{question:query.raw,vectorHits:experienceHits,floor:semanticVectorFloor,...snapshotActivity,limit:Infinity}):[];
   const proposed=[...groupCandidates(semanticView,query.raw,{vectorHits:groupHits,floor:semanticVectorFloor}),...ex];const preparation={};const sections=boundedOrganizationSections(proposed,{diagnostics:preparation,budget:Math.floor((config.deliveryBytes??24000)/3),visible:visibleTurn,question:query.raw});
   organizationCoverage=preparation;
   if(sections.length){knowledgePack??={sections:[],cards:[],sourceTurns:[]};knowledgePack={...knowledgePack,sections:[...knowledgePack.sections.filter(s=>['conflicts','date','recent'].includes(s.kind)),...sections,...knowledgePack.sections.filter(s=>!['conflicts','date','recent'].includes(s.kind))],sourceTurns:[...new Set([...knowledgePack.sourceTurns,...sections.flatMap(s=>s.lines.flatMap(l=>l.turns))])]};}
  }
  if(knowledgePack&&organizationCoverage)knowledgePack.coverage={...knowledgePack.coverage,organization:organizationCoverage,complete:knowledgePack.coverage?.complete!==false&&organizationCoverage.complete};
  if(knowledgePack&&!knowledgePack.sections.length&&knowledgePack.coverage?.complete!==false&&!organizationCoverage?.eligible)knowledgePack=null;
  semanticProspective=[...new Set([...(feature('knowledge.ledgerDueAuthority')?semanticDueTurns:[]),...(pack.prospective??[]).map(o=>o.quoteTurn)].map(t=>t-1))].filter(i=>eligible.has(i)).slice(0,4);
  const failedWindows=[...visibleCoverage.values()].filter(unformed).length,partialWindows=[...visibleCoverage.values()].filter(c=>c.status==='partial').length;
  if(!snapshotOnly&&VIEW_DUMP){try{const {writeFileSync,mkdirSync}=await import('node:fs');mkdirSync(VIEW_DUMP,{recursive:true});const pick=o=>({id:o.id,kind:o.kind,subject:o.subject,text:o.text,quoteTurn:o.quoteTurn,turns:o.turns,closed:o.closed,closedHow:o.closedHow,status:o.status,effectiveStatus:o.effectiveStatus,outcome:o.outcome,possiblyDone:o.possiblyDone,fulfilledBy:o.fulfilledBy,bound:o.bound,window:o.window});
   writeFileSync(path.join(VIEW_DUMP,String(tag).replace(/[^\w.-]/g,'_')+'.json'),JSON.stringify({coverage:[...coverage],objects:semanticView.objects.map(pick),links:semanticView.links},null,0));}catch(e){}}
  semanticDiag={status:'ok',formationTiming,...(sync?.discovery?{discovery:sync.discovery}:{}),...(sync?.discoveryTiming?{discoveryTiming:sync.discoveryTiming}:{}),...(!snapshotOnly&&VIEW_DIGEST?{viewDigest:semanticHash('sha256').update(JSON.stringify(semanticView)).digest('hex')}:{}),windows:sync?.windows??null,committed:sync?.committed??null,rejected:sync?.rejected??null,failed:sync?.failed??null,truncated:sync?.truncated??null,objects:semanticLedger.objects().length,packCards:(pack.cards??[]).length,conflicts:(pack.conflicts??[]).length,aggregate:pack.aggregate?{families:pack.aggregate.families??null,sums:pack.aggregate.sums??null}:null,prospective:turnIds(semanticProspective),dueTurns:semanticDueTurns,closedTurns:semanticClosedTurns.size,packTurns:(knowledgePack?.sourceTurns??[]).slice(0,24),demand:{collection,scope:demandScope,claims:demandClaims,dates:questionDates},entry:pack.entry?{entities:pack.entry.entities??null,recentEntities:pack.entry.recentEntities??null,pronounMode:pack.entry.pronounMode??null,hitSources:pack.entry.hitSources&&typeof pack.entry.hitSources==='object'?Object.fromEntries(Object.entries(pack.entry.hitSources).slice(0,24)):null}:null,vectors:vectorDiag,organizationCoverage,knowledgePreparation:knowledgePack?.coverage??null,coverage:{formedTurns:semanticFormedTurns.size,windows:visibleCoverage.size,failed:failedWindows,partial:partialWindows,uncoveredTurns:uncovered.length,workingGapTurns:gapRows.length,formedThrough}};
 }catch(e){knowledgePack=null;semanticProspective=[];semanticDueTurns=[];semanticFormedTurns=new Set();knowledgeVisible=null;semanticDiag={status:'failed',error:String(e?.message??e).slice(0,160)};}}
 // ---- F3-C1 (W6): knowledge -> retrieval feedback. Only WHICH turns become candidates and how they are protected or
 const fb={aliasExpansion:0,relationAnchors:0,stateView:0,collectionAccounts:0,situations:0,eventGroups:0,eventGroupSelected:0,selectorCards:0,selectorCardRefs:0};
 // F4-CD3: like the product, the feedback needs knowledge.access (it delivers knowledge-derived turns).
 const kiOn=!!(config.semantic&&knowledgeIndex&&knowledgeVisible&&feature('knowledge.access'));
 // F4-CD1: feedback uses the same eligible evidence set as ordinary retrieval.
 const fbTurn=i=>eligible.has(i);
 const extraLanes=[];
 if(kiOn&&feature('knowledge.aliasExpansion')){for(const a of knowledgeIndex.aliasQueriesFor(query.raw,{visible:knowledgeVisible})){const ranking=ws.searchTurns(a.query,poolLimit).map(r=>r.idx).filter(fbTurn);if(ranking.length)extraLanes.push({ranking,weight:a.candidate?.25:.5,name:'alias'});}}
 // F4-CD2: the state view is its own weighted lane (it no longer shares the 12-turn state slice with the claim lane).
 const stateViewTurns=kiOn&&feature('knowledge.stateView')?[...new Set(knowledgeIndex.currentStateTurns(query.raw,{visible:knowledgeVisible}).map(r=>r.turn-1))].filter(fbTurn).slice(0,6):[];
 if(stateViewTurns.length)extraLanes.push({ranking:stateViewTurns,weight:.5,name:'state_view'});
 const {pool,sources}=fuseChannels(vec,bm,ctx,intent,poolLimit,[...new Set([...organized,...semanticLane,...earlyDreamTurns,...encyclopediaTurns,...slots,...claimLane])].slice(0,12),extraLanes);
 // exact counts: pool turns that only a feedback lane brought in
 for(const i of pool){const src=(sources?.[i]??[]).filter(x=>x!=='rrf'&&x!=='vector_floor'&&x!=='lexical_floor');if(src.length&&src.every(x=>x==='alias'))fb.aliasExpansion++;if(src.length&&src.every(x=>x==='state_view'))fb.stateView++;}
 // F4-CD2: feedback admission never evicts a boundary / constraint node (they are shielded for the call), and a turn
 // already in the graph only gains the role (not counted as added).
 const fbAdmit=(i,role,anchors=[])=>{if(!fbTurn(i))return false;if(graph.nodes.has(i))return allocator.admit(i,role,{},anchors)?'present':false;
  const shield=[...graph.nodes.values()].filter(n=>(n.roles.has('boundary')||n.roles.has('constraint'))&&!allocator.protected.has(n.idx)).map(n=>n.idx);
  for(const x of shield)allocator.protected.add(x);try{return allocator.admit(i,role,{},anchors)?'new':false;}finally{for(const x of shield)allocator.protected.delete(x);}};
 let ranking=[],rerankFallback=false;
 if(pool.length){try{const rr=await callHost('rerank',{query:query.ranking,docs:pool.map(i=>previewTurn(histTurns[i],query.ranking,900)),tag:`${tag}#rr`});
 if(!Array.isArray(rr)||rr.length!==pool.length||new Set(rr.map(x=>x?.index)).size!==pool.length||rr.some(x=>!x||!Number.isInteger(x.index)||x.index<0||x.index>=pool.length||!Number.isFinite(x.relevance_score)))throw Error('invalid rerank');ranking=[...rr].sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index);
 }catch{rerankFallback=true;}}
 const primary=(rerankFallback||!ranking.length?pool:ranking.map(x=>pool[x.index])).slice(0,Math.min(B.rerank,poolLimit));
 // Allocate a distinct lane before filling the neutral primary budget.
 if(config.xactivation){for(const [k,lane] of needLanes.entries())for(const i of lane)if(!allocator.focusQueries.has(i))allocator.focusQueries.set(i,query.semanticNeeds[k].query);allocator.protect=Math.min(B.protect,4);allocator.primary(primary.slice(0,6));for(const w of working)if(allocator.admit(w.idx,'working'))allocator.protected.add(w.idx);for(const i of semanticLane)if(allocator.admit(i,'semantic_need'))allocator.protected.add(i);
  for(const e of rankIntentions(intentions,4)){for(const t of [...new Set([...e.latestTurns,...e.dateSourceTurns])].slice(0,2)){const i=t-1;if(eligible.has(i)&&allocator.admit(i,'prospective'))allocator.protected.add(i);}}}
 else allocator.primary(primary);
 const ledgerClosed=i=>config.semantic&&semanticClosedTurns.has(histTurns[i]?.turn);
 // R11-C1: ledger items (already ranked by commitment strength) are capped by the selector's due limit, exact dates first
 // within the same tier; the rest of today's items are not date candidates this turn (no recency cut).
 // The ledger's structured due (the item IS an intent/plan due today) resolves the lexical parse's action-word
 // ambiguity: the matching record of the date-bearing turn is used with ambiguous:false (span/text still verified).
 // R13-C5 (simplified, stated honestly): a record matching today that is activatable as parsed wins. Otherwise, because
 // the ledger item's due date IS today (every ledger due item), the first record whose resolved date equals today is
 // used with its action-word ambiguity cleared (span and text are still verified by the compiler). Nothing more.
 // Measured offline (r11a/b/c tapes): removing the clearing loses the 知遥 promise's date candidate (ZY200 due facts
 // r11b 7/7 -> 5/7, r11c 7/7 -> 5/7), so the rule is kept in this simplified form.
 const ledgerRecord=i=>{const recs=(histTemporal[i]??[]).filter(r=>r.targetDate&&!r.invalid&&!r.contextOnly&&!r.negated&&(r.targetDate===day||dateMatches(r,day)));
  const plain=recs.map(r=>({...r,matchedDay:day})).find(activatableDate);if(plain)return plain;
  if(ledgerDueDate.get(histTurns[i]?.turn)!==day)return null;
  for(const r of recs){if(r.targetDate!==day)continue;const rec={...r,ambiguous:false,matchedDay:day};if(activatableDate(rec))return rec;}return null;};
 // knowledge.ledgerDueAuthority=false: no ledger due lane; the lexical date lane covers formed turns too (below).
 const ledgerAuthority=config.semantic&&feature('knowledge.ledgerDueAuthority');
 const ledgerRank=ledgerAuthority?semanticDueTurns.map((t,k)=>({i:t-1,k,tier:ledgerDueTier.get(t)??9})).filter(x=>eligible.has(x.i)).map(x=>{const rec=ledgerRecord(x.i);return {...x,exact:rec?exactDate(rec,String(histTurns[x.i].user??'')):false};}).sort((x,y)=>x.tier-y.tier||Number(y.exact)-Number(x.exact)||x.k-y.k):[];
 const ledgerDue=new Set(ledgerRank.slice(0,B.due).map(x=>x.i));
 // Date records are parsed once when the source enters the history, not guessed in each consumer.
 const presentation=await opened.session.recallPresentationSnapshot({scopeId:'main',now:new Date(at).toISOString(),sourceCatalog:catalog,visibility:{allowedScopes:new Set(['main']),visibleUntil:histTurns.length,now:new Date(at).toISOString()}});
 const presented=new Set(presentation.keys);
 const requestedDates=config.xactivation?parseTemporal(query.raw,day).filter(r=>r.targetDate&&!r.invalid&&!r.referenceAmbiguous&&!r.contextOnly&&!r.negated&&!['今天','今日','今晚','今早'].includes(r.rawText)).map(r=>r.targetDate):[];
 const reverseDateTurns=[];
 if(requestedDates.length){const matches=[...eligible].filter(i=>histTemporal[i].some(r=>!r.invalid&&!r.referenceAmbiguous&&!r.ambiguous&&!r.contextOnly&&requestedDates.some(d=>r.targetDate===d||dateMatches(r,d))));
  matches.sort((a,b)=>Number(histTemporal[b].some(r=>r.proof&&requestedDates.includes(r.targetDate)))-Number(histTemporal[a].some(r=>r.proof&&requestedDates.includes(r.targetDate)))||sharedStrong(query.raw,histTurns[b].user)-sharedStrong(query.raw,histTurns[a].user)||b-a);
  for(const i of matches.slice(0,6))if(allocator.admit(i,'semantic_need')){reverseDateTurns.push(i);allocator.protected.add(i);}}
 // R10-C2: in semantic mode a FORMED turn gets date candidates only through the ledger (its open items due today, below);
 // the lexical date lane stays for turns the ledger has not formed (tail, uncovered/failed windows, dropped rows).
 // F1-C2: retrieval.dueLexical=false switches the lexical date lanes off (today's and tomorrow's); ledger due items stay.
 const dueLexical=feature('retrieval.dueLexical');
 const lexicalDateLane=i=>dueLexical&&(!ledgerAuthority||!semanticFormedTurns.has(histTurns[i]?.turn));
 const dateRows=[];const datesByIdx=new Map();for(const i of order){const hits=((ledgerClosed(i)&&!ledgerDue.has(i))||(!lexicalDateLane(i)&&!ledgerDue.has(i))?[]:dueDateCandidates(histTemporal[i],day)).filter(x=>!presented.has(occurrenceKey(userSource(histTurns[i].turn),x.record.span,day))&&(!config.xactivation||!obsoleteDate(intentions,histTurns[i].turn,'user',histTurns[i].user,x.record)));if(!hits.length)continue;datesByIdx.set(i,hits.slice(0,B.maxDatesPerNode).map(x=>({...x.record,matchedDay:day})));dateRows.push({idx:i,pr:hits[0].score,actionable:hits.some(x=>activatableDate(x.record))});}
 const eventRows=config.xactivation?dateRows.flatMap(x=>(datesByIdx.get(x.idx)??[]).map(r=>({idx:x.idx,start:r.span?.[0],future:!!r.targetDate&&r.targetDate>civilDay(histMs[x.idx]),...eventHint(histTurns[x.idx].user,r,{day,recordedDay:civilDay(histMs[x.idx]),score:x.pr})}))):[];
 if(config.xactivation)for(const [i,ds] of datesByIdx){const valid=ds.filter(r=>eventHint(histTurns[i].user,r,{day,recordedDay:civilDay(histMs[i])}).actionable);if(valid.length)datesByIdx.set(i,valid);else datesByIdx.delete(i);}
 const eventPicked=config.xactivation?rankEventAnchors(eventRows,8):[];
 const duePicked=config.xactivation?[...new Set(eventPicked.map(r=>r.idx))].slice(0,6):chooseDates(dateRows,histTurns,B.due);
 for(const i of duePicked)if(allocator.admit(i,'due_anchor',{dates:datesByIdx.get(i)})&&config.xactivation)allocator.protected.add(i);
 // R5-E: ledger due candidates (open intents / planned events whose effective due is today in the view) always reach
 // the selector. With a lexical date matching today they carry a D for its pragmatic gate; otherwise they are
 // prospective follow-ups. Nothing is force-activated.
 // R10-C2: one D per open ledger item due today, from its date-bearing turn's own parse (no lexical action-word
 // requirement: the ledger already says it is an intent/plan). The item's summary rides on the candidate row.
 for(const i of ledgerDue){let dates=datesByIdx.get(i);
  if(!dates?.length){const rec=ledgerRecord(i);if(rec&&!presented.has(occurrenceKey(userSource(histTurns[i].turn),rec.span,day))){dates=[rec];datesByIdx.set(i,dates);}}
  const summary=ledgerDueSummary.get(histTurns[i].turn);if(summary)allocator.itemNotes.set(i,summary);
  if(dates?.length?allocator.admit(i,'due_anchor',{dates}):allocator.admit(i,'prospective'))allocator.protected.add(i);}
 // R8-C1: same-day / last-24h turns get reserved, protected slots after the date / due anchors (R9-C7: the reserve never displaces a due anchor) and before the optional lanes (they
 // were admitted last and often rejected when lexical noise had taken every slot). Semantic mode only.
 // R10-C3: contentless acks/greetings (no ledger object and fewer than 6 characters) never take a reserved slot; the
 // remaining last-24h turns are ranked by relevance to the question (BM25 score, vector rank), then recency.
 if(config.semantic){const bmScore=new Map(bmRows.map(r=>[r.idx,r.score])),vecRank=new Map(vec.map((x,k)=>[x,k]));const rel=x=>(bmScore.get(x)??0)+(vecRank.has(x)?1/(1+vecRank.get(x)):0);
  const pool=[];for(const x of order){if(at-histMs[x]>86400000)break;const u=String(histTurns[x].user??'').trim();if([...u].length<6&&!semanticObjectTurns.has(histTurns[x].turn))continue;pool.push(x);}
  pool.sort((a,b)=>rel(b)-rel(a)||histMs[b]-histMs[a]||b-a);
  for(const x of pool.slice(0,feature('retrieval.recentReserve')))if(graph.nodes.has(x)||allocator.admit(x,'recent_anchor'))allocator.protected.add(x);}
 // Tomorrow's appointments are follow-up candidates, not today's verified dates.
 const upcoming=[];if(config.xactivation&&dueLexical){const tomorrow=new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10);const rows=[];for(const i of order){if(ledgerClosed(i))continue;for(const h of dueDateCandidates(histTemporal[i],tomorrow,{conservative:true})){if(obsoleteDate(intentions,histTurns[i].turn,'user',histTurns[i].user,h.record))continue;const r=eventHint(histTurns[i].user,h.record,{day:tomorrow,recordedDay:civilDay(histMs[i]),score:h.score});if(r.strong)rows.push({idx:i,...r});}}for(const r of rankEventAnchors(rows,4))if(allocator.admit(r.idx,'prospective'))upcoming.push(r.idx);}
 // Reserve source-backed boundary and collection evidence before optional associations.
 const boundaries=claimLanes&&(demand.condition||demand.action)?[...new Set([...(config.xactivation?(query.semanticNeeds??[]).filter(n=>n.kind==='condition'||n.kind==='action').flatMap(n=>claims.boundary(n.query,eligible)):[]),...claims.boundary(scene||query.ranking,eligible)])].slice(0,4):[];for(const i of boundaries)allocator.admit(i,'boundary');
 const prospective=(!demand.direct||demand.followup||(config.xactivation&&(demand.action||demand.condition)))?[...new Set([...(claimLanes?claims.prospective(config.xactivation?(scene||query.ranking):query.ranking,histTurns,eligible,now,config.xactivation?4:2):[]),...objectGroups.filter(o=>o.prospective).flatMap(o=>o.turns)])].filter(i=>!ledgerClosed(i)).slice(0,4):[];for(const i of prospective)allocator.admit(i,'prospective');
 if(config.xactivation)for(const i of earlyDreamTurns.slice(0,4))if(allocator.admit(i,'dream_evidence'))allocator.protected.add(i);
 if(kiOn&&feature('knowledge.situations')){const ts=[...new Set(knowledgeIndex.situationTurns(semanticSituationHits,{visible:knowledgeVisible}).map(r=>r.turn-1))].filter(fbTurn).slice(0,4);for(const i of ts){const how=fbAdmit(i,'dream_evidence');if(how){allocator.protected.add(i);if(how==='new')fb.situations++;}}}
 for(const i of semanticProspective)allocator.admit(i,'prospective');
 const stateNodes=new Set(),stateEdges=[];
 // F3-C1.2/.6: confirmed links and identity-cluster siblings of the objects quoted at turns already in the graph. A
 // confirmed pair carries confirmed_<reason> (relationHint is not computed for it); siblings carry event_group and a
 // selected member later brings its candidate siblings along.
 const confirmedPairs=new Set(),eventGroupOf=new Map();
 if(kiOn&&(feature('knowledge.relationAnchors')||feature('knowledge.eventGroups'))){
  const turnToIdx=new Map([...graph.nodes.keys()].map(i=>[histTurns[i].turn,i]));
  // F4-CD2: at most FEEDBACK_REL_NODES turns and half the state-edge quota for these edges, checked BEFORE admission, so
  // statePass keeps its share of the edge limit.
  const nodeCap=6,edgeCap=Math.max(1,Math.floor(B.stateEdgeLimit/2));let nodes=0,edges=0;
  // one call per anchor: a related turn that is itself already a candidate still gets its edge (a joint call would
  // treat it as an anchor and drop it), so event groups and confirmed pairs are known for every candidate
  const relRows=[...turnToIdx.entries()].sort((x,y)=>x[0]-y[0]).flatMap(([t,a])=>knowledgeIndex.confirmedRelationTurns([t],{visible:knowledgeVisible}).map(r=>({...r,anchor:a})));
  for(const r of relRows){
   const i=r.turn-1,a=r.anchor,cluster=r.reason==='cluster';
   if(a===undefined||i===a||!fbTurn(i)||!feature(cluster?'knowledge.eventGroups':'knowledge.relationAnchors'))continue;
   if(edges>=edgeCap||graph.edges.size>=B.edgeLimit)break;
   const relation=cluster?'event_group':'confirmed_'+r.reason;if(graph.edges.has(JSON.stringify([a,i,relation])))continue;
   if(!graph.nodes.has(i)&&nodes>=nodeCap)continue;
   const how=fbAdmit(i,'related',[a]);if(!how||!graph.relate(a,i,relation))continue;
   edges++;if(how==='new')nodes++;
   if(cluster){const at=histTurns[a].turn,st=histTurns[i].turn,g=eventGroupOf.get(at)??eventGroupOf.get(st)??new Set([at]);g.add(st);eventGroupOf.set(at,g);eventGroupOf.set(st,g);if(how==='new')fb.eventGroups++;}
   else{confirmedPairs.add(a+'|'+i);if(how==='new')fb.relationAnchors++;}
  }
 }
 const statePassOn=feature('retrieval.statePass');
 function statePass(anchors){if(!statePassOn)return;const rows=[];for(const a of anchors){if(!graph.nodes.has(a))continue;const keys=new Set((histSignals[a]??[]).map(x=>x.key));const hits=new Set(ws.searchTurns(associationText(histTurns[a]),32).map(r=>r.idx));
   for(const i of eligible)if((histSignals[i]??[]).some(x=>keys.has(x.key)))hits.add(i);
   for(const i of hits){if(i===a||!eligible.has(i)||histMs[i]<histMs[a]||(histMs[i]===histMs[a]&&i<a)||confirmedPairs.has(a+'|'+i))continue;const same=(histSignals[i]??[]).some(x=>keys.has(x.key)),overlap=sharedStrong(associationText(histTurns[a]),associationText(histTurns[i])),hint=relationHint(a,i,histTurns,histSignals);if(!same&&(!['possible_update','possible_condition','possible_conflict'].includes(hint)||overlap<3))continue;rows.push({idx:i,anchor:a,relation:hint,score:(same?10:0)+Math.min(overlap,6)});}
 }rows.sort((a,b)=>b.score-a.score||histMs[b.idx]-histMs[a.idx]||b.idx-a.idx);
 for(const r of rows){if(stateEdges.length>=B.stateEdgeLimit||graph.edges.size>=B.edgeLimit)break;if(!graph.nodes.has(r.anchor))continue;const present=graph.nodes.has(r.idx);if(!present&&!stateNodes.has(r.idx)&&stateNodes.size>=B.state)continue;
   const edgeKey=JSON.stringify([r.anchor,r.idx,r.relation]);if(graph.edges.has(edgeKey))continue;if(allocator.admit(r.idx,'state_candidate',{},[r.anchor])){if(!present)stateNodes.add(r.idx);if(graph.relate(r.anchor,r.idx,r.relation))stateEdges.push(r);}}
 }
 statePass([...new Set([...primary.slice(0,6),...duePicked,...boundaries,...prospective,...(config.xactivation?[...working.map(w=>w.idx),...semanticLane,...earlyDreamTurns]:[])])]);
 if(config.xactivation)for(const i of primary.slice(6))if(graph.nodes.size<allocator.max)allocator.admit(i,'retrieved');
 attention=allocateDemand(demand,B,{strong:primary.length>0&&sharedStrong(query.raw,associationText(histTurns[primary[0]]))>=4,dates:duePicked.length,state:stateEdges.length,objects:objectGroups.length,boundaries:boundaries.length,prospective:prospective.length,visible:eligible.size});
 allocator.max=Math.max(graph.nodes.size,attention.candidate);
 // Source-backed object groups supply evidence, not trusted conclusions. Protect
 // revision sources in the graph and expose only IDs actually admitted below.
 for(const o of objectGroups){const anchor=o.turns.find(i=>graph.nodes.has(i));if(anchor===undefined)continue;for(const i of o.turns){if(i===anchor)continue;if(allocator.admit(i,'object_evidence',{},[anchor]))graph.relate(anchor,i,'possible_object');}}

 let recent=0;for(const i of order){if(recent>=B.recent||at-histMs[i]>86400000)break;if(!graph.nodes.has(i)&&allocator.admit(i,'recent_anchor'))recent++;}
 const collectionQ=isCollection(demand.collection);
 const collectionQueries=config.xactivation&&collectionQ?[query.ranking,...(query.semanticNeeds??[]).filter(n=>n.kind==='collection').map(n=>n.query)]:[query.ranking];
 const collection=!feature('retrieval.collection')||(collectionMode==='single'&&!collectionQ)?[]:roundRobinNeeds(collectionQueries.map(q=>collectionCandidates(q,ws.searchTurns(q,config.xactivation&&collectionQ?eligible.size:160),primary,histTurns,eligible,attention.collectionReserve,collectionMode==='single'?true:collectionQ&&config.xactivation)),attention.collectionReserve);for(const i of collection)if(allocator.admit(i,'collection')&&config.xactivation&&collectionQ)allocator.protected.add(i);
 // Enumerate every hub member for a collection question (protected; bounded at 12 by collect()).
 if(hubCollection&&isCollection(demand.collection||isCollectionQuery(query.raw)))for(const a of hubCollection.rows){const i=a.quoteTurn-1;if(eligible.has(i)&&allocator.admit(i,'collection'))allocator.protected.add(i);}
 if(kiOn&&feature('knowledge.collectionAccounts')&&collectionQ){const ts=[...new Set(knowledgeIndex.accountMemberTurns(query.raw,{visible:knowledgeVisible,scope:demandScope}).map(r=>r.turn-1))].filter(fbTurn).slice(0,Math.min(12,attention.collectionReserve));for(const i of ts){const how=fbAdmit(i,'collection');if(how){allocator.protected.add(i);if(how==='new')fb.collectionAccounts++;}}}
 const seeds=!feature('retrieval.association')?[]:gapSeeds(primary.filter(i=>graph.nodes.has(i)),duePicked.filter(i=>graph.nodes.has(i)),[...graph.nodes.values()].filter(n=>n.roles.has('state_candidate')).map(n=>n.idx),histTurns,query);
 let vectors={};if(seeds.length)try{vectors=await ws.vectors.scoreTurns(seeds)??{};}catch{/* lexical fallback */}
 const chrono=new Map([...order].reverse().map((i,r)=>[i,r]));const rankings=seeds.map(anchor=>({anchor,rows:rankRelated({anchor,lexical:ws.searchTurns(associationText(histTurns[anchor]),32),vector:vectors[String(anchor)]??[],eligible,turns:histTurns,signals:histSignals,question:query.ranking,cosMin:config.cosMin,chronologicalOrder:chrono,times:histMs})}));
 const related=new Set(),pairs=new Set(),assocRows=[];for(let round=0;round<2;round++)for(const {anchor,rows} of rankings){if(!graph.nodes.has(anchor))continue;for(const r of rows.slice(0,8)){const k=JSON.stringify([anchor,r.idx]);if(pairs.has(k)||(!related.has(r.idx)&&related.size>=B.related))continue;if(!allocator.admit(r.idx,'related',{},seeds))continue;graph.relate(anchor,r.idx,r.relation);related.add(r.idx);pairs.add(k);assocRows.push({...r,anchor});break;}}
 statePass([...related].filter(i=>graph.nodes.has(i)));
 const recovered=feature('retrieval.gapRecovery')?recoverEvidenceGaps(demand,graph,claims,eligible,query.ranking,(i,role)=>allocator.admit(i,role),{turns:histTurns,now,semanticNeeds:query.semanticNeeds??[],afterRound:statePass}):{diagnostics:[],recovered:[]};
 const gaps=recovered.diagnostics,gapRecovered=recovered.recovered.map(r=>({need:r.need,turn:histTurns[r.idx].turn,round:r.round}));

 // Date-bearing candidates are protected before the optional set search.
 for(const n of graph.nodes.values())if(datesByIdx.has(n.idx)&&(!config.xactivation||eventRows.some(r=>r.idx===n.idx&&r.actionable)))graph.add(n.idx,'due_anchor',{dates:datesByIdx.get(n.idx)});
 const optimized=allocator.optimizeIndependent();if(optimized.added.length)statePass(optimized.added.map(n=>n.idx));
 // A record already admitted for a task can also be date-relevant without consuming another slot.
 for(const n of graph.nodes.values())if(datesByIdx.has(n.idx)&&(!config.xactivation||eventRows.some(r=>r.idx===n.idx&&r.actionable)))graph.add(n.idx,'due_anchor',{dates:datesByIdx.get(n.idx)});graph.assert();
 let {total:previewBytes,listed}=allocator.preview(day);
 let snapshot=sealCandidates(graph,listed,day,tail.map(t=>({turn:t.turn,time:t.time,text:fmtTurnText(t)})),{selected:attention.selected,due:attention.due});let candidatePayload={candidates:snapshot.candidates,relation_hints:snapshot.relation_hints};let candidatePayloadBytes=Buffer.byteLength(JSON.stringify(candidatePayload));if(candidatePayloadBytes>B.candidatePayloadBytes)throw Error('candidate metadata budget invariant');
 let codec=identityCodec(snapshot);let wireCandidateBytes=Buffer.byteLength(JSON.stringify({candidates:codec.candidates,relation_hints:codec.relation_hints}));if(wireCandidateBytes>B.candidatePayloadBytes)throw Error("model-facing candidate budget invariant");
 let quantities=config.arithmetic&&/总共|一共|合计|总额|差多少|还剩|剩余|最少|最多|最小|最大|加起来|减去|总计/u.test(query.raw)?quantityOperands(snapshot,histTurns):[];
 // R5-E: in semantic mode the ledger is the only state authority: no legacy intention/object state hints
 // (status, activation, model_hypothesis) reach the selector, so none can contradict the ledger.
 const intentionHints=()=>config.semantic?[]:intentions.filter(e=>['today','tomorrow','followup','closed'].includes(e.current)).map(e=>({id:'td:'+e.id,kind:'intention',status:e.latestTurns.every(t=>codec.candidates.some(c=>c.turn===t))?e.state:'unknown',statusAuthority:e.authority,activation:e.latestTurns.every(t=>codec.candidates.some(c=>c.turn===t))?e.current:'unknown',members:e.turns.map(t=>codec.candidates.find(c=>c.turn===t)?.id).filter(Boolean)})).filter(e=>e.members.length).slice(0,8);
 // F3-C2 (W7): the RENDERED knowledge cards (so every card shown can be delivered) join object_groups as kind "card" with
 // request-local K-ids; the selector still makes ONE selection of E/C ids and may name the cards it used in `cards`.
 const selectorCardsOn=kiOn&&feature('knowledge.selectorCards')&&Array.isArray(knowledgePack?.cards)&&knowledgePack.cards.length>0;
 // F4-CD3: K-ids map only to cards the selector was actually shown (after the byte budget), and every attempt starts
 // from no references (a failed attempt's refs never survive).
 const cardIdOf=new Map(),cardHints=cc=>!selectorCardsOn?[]:knowledgePack.cards.map((c,k)=>({id:'K'+(k+1),card:c.id,kind:'card',label:String(c.label??'').slice(0,24),members:(c.memberTurns??[]).map(t=>cc.candidates.find(x=>x.turn===t)?.id).filter(Boolean)}));
 const shownCards=groups=>{cardIdOf.clear();return groups.map(o=>{if(o.kind!=='card')return o;cardIdOf.set(o.id,o.card);const {card,...wire}=o;return wire;});};
 let referencedCards=new Set(),cardIssues=[];
 const takeCards=raw=>{if(!selectorCardsOn)return;referencedCards=new Set();if(raw==null)return;if(!Array.isArray(raw)){cardIssues.push('cards structure');return;}const out=new Set();for(const x of raw){const id=cardIdOf.get(x);if(id)out.add(id);else cardIssues.push('unknown card '+String(x).slice(0,12));}referencedCards=out;};
 const objectHints=[...intentionHints(),...objectGroups.map(o=>({id:o.id,kind:o.kind,...(config.semantic?{}:{status:o.status,statusAuthority:o.statusAuthority}),identityUncertain:o.identityUncertain,claimConflict:o.claimConflict,identityGroup:o.identityGroup,identityDisposition:o.identityDisposition,members:o.turns.map(i=>codec.candidates.find(c=>c.turn===histTurns[i].turn)?.id).filter(Boolean)})).filter(o=>o.members.length>1)].slice(0,8);
 objectHints.push(...cardHints(codec));
 while(objectHints.length&&Buffer.byteLength(JSON.stringify({candidates:codec.candidates,relation_hints:codec.relation_hints,object_groups:objectHints.map(({card,...w})=>w)}))>B.candidatePayloadBytes)objectHints.pop();
 objectHints.splice(0,objectHints.length,...shownCards(objectHints));fb.selectorCards=objectHints.filter(o=>o.kind==='card').length;
 let payload={...(quantities.length?{quantities:quantities.map(({id,evidence,literal})=>({id,evidence,literal}))}:{}),now,query:{raw:query.raw,expanded:scene||query.expanded,demand:query.demand.kinds,referenceTime:now,...(config.xactivation?{semantic_needs:query.semanticNeeds??[],allow_search:true}:{})},attention:{target:attention.target,max:attention.selected,activationMax:attention.due},object_groups:objectHints,current_conversation:codec.context,candidates:codec.candidates,relation_hints:codec.relation_hints};
 const messages=[{role:'system',content:compileSelector(snapshot,{semantic:config.semantic,promptSet:feature('delivery.promptSet'),cards:objectHints.some(o=>o.kind==='card')})+(config.xactivation?'\nquery.allow_search=true 时，如候选仍缺少当前活动所需的必要条件、状态更新或承诺证据，可额外返回 queries:[具体对象及所缺属性]，最多2条；无缺口返回空数组。working 是之前已交付且可能适用的原话，需核对当前活动，不自动执行。prospective 可能是临近事项，不把明天当今天。优先使用适用边界与有效状态。':'')+(quantities.length?'\n可选 calculate: [\"SUM\",\"N1\",\"N2\"]；仅在用户明确要求算术且原文支持同一单位及正确操作数时填写。支持 SUM、DIFFERENCE（前项减后项）、MIN、MAX。必须选择相应E，不能把重复描述计为多个事件。不能确定则省略。':'')},{role:'user',content:JSON.stringify(payload)}];
 const replay=[];let arithmetic=null,followupQueries=[],followupAdded=[],deepWindows=new Map();
 const deep=feature('retrieval.deepExploration')?new DeepExploration({turns:histTurns,times:histMs,eligible,dayOf:civilDay,rounds:feature('retrieval.followupRounds')}):null;
 const deepInstruction=deep?'\n可选 search_windows:[{\"query\":\"与 queries 完全相同的检索词\",\"from\":\"YYYY-MM-DD\",\"to\":\"YYYY-MM-DD\"}]，仅当已知原话记录日期范围时缩小检索；这不是事件发生日期。不确定则不填。基于已经访问的证据继续寻找缺口，不重复同义查询。':'';
 if(deep){deep.mark(listed.map(c=>c.turn-1));messages[0].content+=deepInstruction;}
 let decision=null,attempts=0,errors=[],actualCurationBytes=0;if(listed.length){for(const tokens of B.decisionTokens){attempts++;try{
  referencedCards=new Set();
  const requestMessages=attempts===1?messages:[...messages,{role:'system',content:'上次输出无法恢复：'+errors.at(-1)+'。请只输出合法 JSON，使用本次 '+(quantities.length?'E/C/D/N':'E/C/D')+' 标识，不猜测编号。无法判断关系或激活时返回空数组。'}];
  actualCurationBytes+=requestMessages.reduce((n,m)=>n+Buffer.byteLength(m.content),0);
  const output=await callHost('chat',{messages:requestMessages,tag:`${tag}#c${attempts===1?'':attempts}`,max_tokens:tokens});if(config.replay)replay.push({messages:requestMessages,output,max_tokens:tokens});
  const rawDecision=parseJsonObj(output);if(config.xactivation)followupQueries=[];if(config.xactivation&&Array.isArray(rawDecision?.queries))followupQueries=[...new Set(rawDecision.queries.filter(q=>typeof q==='string'&&q.trim()&&q.length<=240).map(q=>q.trim()))].filter(q=>q!==query.raw&&!(query.semanticNeeds??[]).some(n=>n.query===q)).slice(0,2);if(deep)deepWindows=searchWindows(rawDecision?.search_windows,followupQueries,day);const decoded=decodeDecision(codec,rawDecision);if(!decoded)throw Error('invalid JSON');
  decision=sanitizeDecision(decoded,snapshot,{policy:feature('delivery.promptSet')});if(!decision)throw Error('unrecoverable selection');
  validateWithBackend(DECISION_SCHEMA,{selected:decision.selected,activate:decision.activate,relations:decision.relations},'$.decision');
  arithmetic=quantities.length?recoverCalculation(rawDecision.calculate,quantities,decision):null;
  takeCards(rawDecision?.cards); // F4-CD3: card refs only from the attempt that is kept
  for(const err of decision.recoveryIssues??[])errors.push('sanitized:'+err);break;
 }catch(e){decision=null;referencedCards=new Set();errors.push(String(e?.message??e));}}}
 // Bounded pre-answer evidence search; no answer feedback.
 // Preserve first decision if expansion fails; never reuse IDs across snapshots.
 let sufficiency=null;
 // F1-C2 retrieval.sufficiency: collection (default) | broad (the baseline trigger: collection, needs or gaps) | off.
 const sufficiencyMode=feature('retrieval.sufficiency');
 const sufficiencyDue=sufficiencyMode==='broad'?(collectionQ||(query.semanticNeeds??[]).length||gaps.length):sufficiencyMode==='collection'?collectionQ:false;
 // The standalone sufficiency judge flagged 77% of items insufficient (most follow-ups added
 // nothing). By default it only runs for collection/enumeration demands, where completeness
 // is the question itself; feature "sufficiency" restores the broad trigger for A/B runs.
 if(config.xactivation&&decision&&!arithmetic&&!followupQueries.length&&sufficiencyDue){
  try{const req={question:query.raw,needs:query.semanticNeeds??[],collection:!!collectionQ,...(selectorCardsOn?{cards:objectHints.filter(o=>o.kind==='card').map(({id,label,members})=>({id,label,members}))}:{}),selected:codec.candidates.filter(c=>decision.selected.includes(c.turn)),other_candidates:codec.candidates.filter(c=>!decision.selected.includes(c.turn))};const raw=await callHost('chat',{messages:[{role:'system',content:feature('delivery.promptSet')==='baseline'?B.promptSetsBaseline.sufficiency:SUFFICIENCY_PROMPT},{role:'user',content:JSON.stringify(req)}],tag:tag+'#sufficiency',max_tokens:384});
   sufficiency=parseSufficiency(parseJsonObj(raw),{excluded:[query.raw,...(query.semanticNeeds??[]).map(n=>n.query)]});if(sufficiency)followupQueries=sufficiency.queries;
  }catch(e){sufficiency=null;}
 }
 let pendingFollowup=[...followupQueries];const seenFollowup=new Set(followupQueries);
 const followupRounds=feature('retrieval.followupRounds');
 for(let round=0;round<followupRounds&&config.xactivation&&decision&&!arithmetic&&pendingFollowup.length;round++){const lastRound=round>=followupRounds-1;
  const roundQueries=deep?deep.accept(pendingFollowup):pendingFollowup;pendingFollowup=[];if(!roundQueries.length)break;const previousAdded=followupAdded.length;
  const old={snapshot,codec,listed,previewBytes,candidatePayloadBytes,wireCandidateBytes,quantities,decision,arithmetic},oldMax=allocator.max,oldCards=new Set(referencedCards),oldCardIds=new Map(cardIdOf);const oldNodes=structuredClone(graph.nodes),oldEdges=structuredClone(graph.edges),oldEvents=allocator.events.length,oldProtected=new Set(allocator.protected);const oldStateNodes=new Set(stateNodes),oldStateEdges=stateEdges.length,oldFocus=new Map(allocator.focusQueries);
  try{
   const lanes=await needSearch(roundQueries.map(q=>({kind:'fact',query:q})),deep,deepWindows);
   for(const [k,lane] of lanes.entries())for(const i of lane)if(!allocator.focusQueries.has(i))allocator.focusQueries.set(i,roundQueries[k]);
   const additions=roundRobinNeeds(lanes,4).filter(i=>!graph.nodes.has(i));
   // Reallocate neutral, unselected candidates for evidence the agent asked for.
   const selectedIndices=new Set(decision.selected.map(t=>t-1));for(const i of selectedIndices)allocator.protected.add(i);
   // Make room for requested evidence before evicting neutral candidates (bounded by the pool).
   allocator.max=Math.min(B.pool,Math.max(allocator.max,graph.nodes.size)+additions.length);
   for(const i of additions){if(graph.nodes.size>=allocator.max){const victim=[...graph.nodes.values()].reverse().find(n=>!selectedIndices.has(n.idx)&&!allocator.protected.has(n.idx)&&[...n.roles].every(r=>['retrieved','recent_anchor','related'].includes(r)));if(victim)graph.remove(victim.idx);}
    if(graph.nodes.size<allocator.max&&allocator.admit(i,'semantic_need')){followupAdded.push(i);allocator.protected.add(i);}}
   const reused=roundRobinNeeds(lanes,4).filter(i=>graph.nodes.has(i));
   // Re-curate only when the search surfaced evidence not already shown to the selector.
   if(followupAdded.length>previousAdded){
    for(const i of reused)allocator.admit(i,'semantic_need');
    statePass([...new Set([...followupAdded.slice(previousAdded),...reused])]);({total:previewBytes,listed}=allocator.preview(day));snapshot=sealCandidates(graph,listed,day,tail.map(t=>({turn:t.turn,time:t.time,text:fmtTurnText(t)})),{selected:attention.selected,due:attention.due});codec=identityCodec(snapshot);candidatePayloadBytes=Buffer.byteLength(JSON.stringify({candidates:snapshot.candidates,relation_hints:snapshot.relation_hints}));wireCandidateBytes=Buffer.byteLength(JSON.stringify({candidates:codec.candidates,relation_hints:codec.relation_hints}));if(Math.max(candidatePayloadBytes,wireCandidateBytes)>B.candidatePayloadBytes)throw Error('expanded candidate budget');
    const expandedPayload={...payload,query:{...payload.query,allow_search:!lastRound,followup_queries:roundQueries},candidates:codec.candidates,relation_hints:codec.relation_hints,object_groups:shownCards([...intentionHints(),...cardHints(codec)].filter(o=>o.kind!=='card'||cardIdOf.has(o.id))),quantities:[]};
    const m=[{role:'system',content:compileSelector(snapshot,{semantic:config.semantic,promptSet:feature('delivery.promptSet'),cards:selectorCardsOn})+(deep&&!lastRound?deepInstruction:'')+(!lastRound?'\n复核所有证据；若仍缺必要证据可返回至多2条 queries，否则最终裁决。':'\n这是最后一轮补查；复核所有证据，只返回最终裁决，不再查询。')},{role:'user',content:JSON.stringify(expandedPayload)}];
    attempts++;actualCurationBytes+=m.reduce((n,x)=>n+Buffer.byteLength(x.content),0);const output=await callHost('chat',{messages:m,tag:tag+'#c_followup'+(round?round+1:''),max_tokens:448});if(config.replay)replay.push({messages:m,output,max_tokens:448});
    const rawNext=parseJsonObj(output);const next=sanitizeDecision(decodeDecision(codec,rawNext),snapshot,{policy:feature('delivery.promptSet')});if(!next)throw Error('invalid expanded decision');takeCards(rawNext?.cards);validateWithBackend(DECISION_SCHEMA,{selected:next.selected,activate:next.activate,relations:next.relations},'$.decision');decision=next;arithmetic=null;if(deep)deep.mark(listed.map(c=>c.turn-1));
    if(!lastRound&&Array.isArray(rawNext?.queries)){pendingFollowup=[...new Set(rawNext.queries.filter(q=>typeof q==='string'&&q.trim()&&q.length<=240).map(q=>q.trim()))].filter(q=>!seenFollowup.has(q)&&q!==query.raw&&!(query.semanticNeeds??[]).some(n=>n.query===q)).slice(0,2);for(const q of pendingFollowup){seenFollowup.add(q);followupQueries.push(q);}if(deep)deepWindows=searchWindows(rawNext?.search_windows,pendingFollowup,day);}
   }
  }catch(e){({snapshot,codec,listed,previewBytes,candidatePayloadBytes,wireCandidateBytes,quantities,decision,arithmetic}=old);referencedCards=oldCards;cardIdOf.clear();for(const [k,v] of oldCardIds)cardIdOf.set(k,v);allocator.max=oldMax;graph.nodes=oldNodes;graph.edges=oldEdges;allocator.events.length=oldEvents;allocator.protected=oldProtected;allocator.focusQueries=oldFocus;stateNodes.clear();for(const i of oldStateNodes)stateNodes.add(i);stateEdges.length=oldStateEdges;errors.push('followup: '+String(e?.message??e));followupAdded.length=previousAdded;break;}
 }
 const fallback=!!listed.length&&!decision;if(!decision)decision=fallbackDecision(graph,query,snapshot);
 // F4-CD3: never bring back what the selector judged superseded / cancelled / completed / contradicted or unresolved;
 // an added sibling is marked BACKGROUND.
 if(eventGroupOf.size&&!fallback){const maxSel=snapshot.limits?.selected??B.selected,cand=new Set(snapshot.candidates.map(c=>c.turn)),sel=[...decision.selected],added=[];
  const vetoed=new Set([...(decision.relations??[]).filter(r=>['SUPERSEDE','CANCEL','COMPLETE','CONTRADICT'].includes(r[2])).flatMap(r=>r[2]==='CONTRADICT'?r.slice(0,2):[r[0]]),...(decision.unresolved??[]).map(u=>u[0])]);
  for(const t of decision.selected){if(vetoed.has(t))continue;for(const st of [...(eventGroupOf.get(t)??[])].sort((x,y)=>x-y)){if(sel.length>=maxSel)break;if(cand.has(st)&&!sel.includes(st)&&!vetoed.has(st)){sel.push(st);added.push(st);fb.eventGroupSelected++;}}}
  if(added.length)decision={...decision,selected:sel,usage:[...(decision.usage??[]),...added.map(t=>[t,'BACKGROUND'])]};}
 const selected=decision.selected;const selectedSet=new Set(selected);const temporal={};if(config.dateproof){for(const n of graph.nodes.values())if(selectedSet.has(n.turn))temporal[n.turn]=histTemporal[n.idx].filter(r=>r.proof);for(const t of tail){const idx=tailTurns.indexOf(t);temporal[t.turn]=tailTemporal[idx].filter(r=>r.proof);}}
 let tieredDreamDiag={status:'disabled'},tieredMemory=null;
 if(config.tiereddream&&tieredDream){
  try{
   tieredDreamDiag=earlyTieredDiag??await tieredDream.sync({histTurns,histMs,eligible,currentDay:day,callModel:({messages,max_tokens,tag:mTag})=>callHost('tiered_dream',{messages,max_tokens,tag:mTag}),callModelBatch:({requests,concurrency})=>callHost('tiered_dream_batch',{requests,concurrency}),tag});
   tieredMemory=tieredDream.recall({question:query.raw,rankingQuery:config.xactivation?[scene||query.ranking,...(query.semanticNeeds??[]).map(n=>n.query)].join('\n'):query.ranking,currentDay:day,histTurns,eligible,anchorTurns:selected.filter(t=>!earlyDreamTurns.includes(t-1)||bm.includes(t-1)||vec.includes(t-1)||ctx.includes(t-1))});
   const tailTurnSet=new Set(tail.map(t=>t.turn));
   const eligibleTurnSet=new Set([...eligible].map(i=>histTurns[i]?.turn).filter(Number.isInteger));
   const approvedArchiveSources=new Set([...tieredMemory.daily,...tieredMemory.archive].flatMap(e=>e.turns));
   const safeBackfill=(tieredMemory.backfillTurns??[]).filter(t=>{
    if(config.xactivation&&approvedArchiveSources.size&&!approvedArchiveSources.has(t))return false;
    if(!Number.isInteger(t)||!eligibleTurnSet.has(t)||selectedSet.has(t)||tailTurnSet.has(t))return false;
    const ms=histMs[t-1];
    return Number.isFinite(ms)&&civilDay(ms)<day;
   }).slice(0,2);
   tieredMemory={...tieredMemory,backfillTurns:safeBackfill};
   const linkedDaily=tieredMemory.daily.filter(d=>Array.isArray(d.linkedTurns)&&d.linkedTurns.length).length;
   const linkedArchive=tieredMemory.archive.filter(a=>Array.isArray(a.linkedTurns)&&a.linkedTurns.length).length;
   tieredDreamDiag={...tieredDreamDiag,recalledDaily:tieredMemory.daily.length,recalledArchive:tieredMemory.archive.length,linkedDaily,linkedArchive,backfillTurns:safeBackfill,charCount:tieredMemory.charCount,dateSignals:tieredMemory.dateSignals};
  }catch(e){tieredMemory=null;tieredDreamDiag={status:'failed',error:String(e?.message??e).slice(0,120)};}
 }
 const hubPage=hubCollection?{hubs:hubCollection.hubs,rows:hubRows(hubCollection).filter(r=>r.turns.every(t=>eligible.has(t-1))),sums:hubCollection.sums,truncated:hubCollection.truncated}:null;
 const planPack=selectorCardsOn?{...knowledgePack,selectedCards:knowledgePack.cards.filter(c=>referencedCards.has(c.id)||c.aggregate===true).map(c=>c.id)}:knowledgePack;
 fb.selectorCardRefs=referencedCards.size;
 const plan={...deliveryPlan(snapshot,decision,temporal,fallback,tieredMemory,hubPage,planPack),...(arithmetic&&!fallback?{arithmetic}:{}),...(config.semantic?{ledgerFormedTurns:[...new Set(decision.selected)].filter(t=>semanticFormedTurns.has(t)).sort((a,b)=>a-b)}:{})};const links=snapshot.relation_hints;const selectedSorted=[...selected].sort((a,b)=>a-b),dueTurns=snapshot.candidates.filter(n=>n.dates?.length).map(n=>n.turn),activatedTurns=[...new Set(decision.activate.map(x=>x[0]))];
 const diagnostic={version:B.version,features:B.features,featureDigest:featureDigest(config.features),knowledgeFeedback:{...fb,...(cardIssues.length?{cardIssues:cardIssues.slice(0,8)}:{}),...(selectorCardsOn?{selectedCards:planPack.selectedCards}:{})},collectionDecision:{mode:collectionMode,collection:collectionDecision.collection,source:collectionDecision.source,...(collectionDecision.votes?{votes:collectionDecision.votes}:{})},workspace:{snapshot:ws.snapshotKey,lexical:ws.stats.lexical,claims:ws.stats.claims},query,...(config.xactivation?{xactivation:{workingTurns:turnIds(working.map(w=>w.idx)),semanticNeedLanes:needDiagnostics,eventCandidateCount:eventRows.length,encyclopedia:encyclopediaDiag,semantic:semanticDiag,eventTurns:turnIds(duePicked),upcomingTurns:turnIds(upcoming),dreamCandidateTurns:turnIds(earlyDreamTurns),dreamVectorTurns:turnIds(dreamVectorTurns),reverseDateTurns:turnIds(reverseDateTurns),sufficiency,intentions:intentions.map(e=>({id:e.id,state:e.state,current:e.current,turns:e.turns})),followupQueries,followupAdded:turnIds(followupAdded),...(deep?{deepExploration:{queries:deep.queries.size,visited:deep.visited.size,trace:deep.trace}}:{})}}:{}),filteredHistory:histTurns.length-eligible.size,filteredTail:tailTurns.length-tail.length,candidateTurns:listed.map(c=>c.turn),selectedTurns:selectedSorted,activatedTurns,decision,links,allocation:allocator.events,optionalSetOptimization:{before:optimized.before,after:optimized.after,added:turnIds(optimized.added.map(n=>n.idx)),removed:turnIds(optimized.removed)},curationAttempts:attempts,curationErrors:errors,fallback,rerankFallback,previewBytes,candidatePayloadBytes,wireCandidateBytes,curationInputBytes:listed.length?messages.reduce((n,m)=>n+Buffer.byteLength(m.content),0):0,curationInputBytesTotal:actualCurationBytes,attention,organization,tieredDream:tieredDreamDiag,demandDiagnostic,semanticLane:turnIds(semanticLane),gaps,gapRecovered,...(config.replay?{replay:{snapshot,attempts:replay,plan}}:{}),claimTurns:turnIds(claimLane),boundaryTurns:turnIds(boundaries),prospectiveTurns:turnIds(prospective),parameters:{...config,pool:poolLimit,rerankTop:Math.min(B.rerank,poolLimit),selected:attention.selected,candidate:attention.candidate},bm25Turns:turnIds(bm),bm25Scores:bmRows.map(r=>({turn:histTurns[r.idx].turn,score:r.score})),vectorTurns:turnIds(vec),contextTurns:turnIds(ctx),contextUsed:!!query.expanded,contextRerank:query.ranking!==query.raw,intentTurns:turnIds(intent),slotQueryTurns:turnIds(slots),collectionTurns:turnIds(collection),poolTurns:turnIds(pool),poolSources:Object.fromEntries(pool.map(i=>[histTurns[i].turn,sources[i]])),rerank:ranking.map(r=>({turn:histTurns[pool[r.index]].turn,score:r.relevance_score})),associationSeeds:turnIds(seeds),association:assocRows.map(r=>({...r,turn:histTurns[r.idx].turn,anchor_turn:histTurns[r.anchor].turn})),dateCandidates:snapshot.candidates.filter(n=>n.dates?.length).map(n=>({turn:n.turn,dates:n.dates})),dateLaneCount:dateRows.length};
 if(config.xactivation&&tailActive){const modes=new Map(decision.usage??[]);const active=new Set(decision.activate.map(x=>x[0]));const excluded=new Set([...(decision.unresolved??[]).map(u=>u[0]),...(decision.relations??[]).filter(r=>['SUPERSEDE','CANCEL','COMPLETE','CONTRADICT'].includes(r[2])).flatMap(r=>r[2]==='CONTRADICT'?r.slice(0,2):[r[0]])]);const fresh=selected.filter(t=>!fallback&&!excluded.has(t)&&!active.has(t)&&['DIRECT','CONSTRAINT','VERIFY'].includes(modes.get(t))).map(t=>({idx:t-1,mode:modes.get(t)}));const retained=working.filter(w=>retainedWorking.has(w.idx)&&!excluded.has(w.idx+1)&&!active.has(w.idx+1));workingOffer={token,rows:fresh,retained};}
 return {selectedTurns:selectedSorted,selectionPriority:selected,poolTurns:turnIds(pool),tailTurns:tail.map(t=>t.turn),dueTurns,activatedTurns,stateTurns:[...graph.nodes.values()].filter(n=>n.roles.has('state_candidate')).map(n=>n.turn),candCount:listed.length,decision,deliveryPlan:plan,temporal,association:{active:assocRows.length>0,related:links,replaced:allocator.events.filter(e=>e.action==='replaced').map(e=>e.turn),candidateTurns:listed.map(c=>c.turn)},v52:diagnostic,schemaBackend};
}

async function dispatch(req) {
  switch (req.op) {
    case 'init': return init(req.config);
    case 'ingest': return ingest(req.turn);
    case 'begin_tail': return beginTail();
    case 'rewind': return rewind(req.token);
    case 'prepare': return prepareRequest(req);
    case 'retrieve': return retrieve(req);
    case 'form': return form(req);
    case 'commit_working': {
      if(!config.xactivation||!tailActive||!workingOffer||req.token!==workingOffer.token||!Array.isArray(req.turns)||req.turns.some(t=>!Number.isInteger(t)))throw new RequestInputError('invalid working receipt');
      const delivered=new Set(req.turns);workingRows=[...new Map([...workingOffer.rows.filter(w=>delivered.has(w.idx+1)),...workingOffer.retained.filter(w=>delivered.has(w.idx+1))].map(w=>[w.idx,w])).values()].sort((a,b)=>Number(b.mode==='CONSTRAINT')-Number(a.mode==='CONSTRAINT')).slice(0,4);workingOffer=null;return {count:workingRows.length};
    }
    case 'presented': {
      await flushPendingCaptures();
      const {turn,start,at,eventId,offeredAt}=req;
      if(!Number.isFinite(Date.parse(offeredAt))||Date.parse(at)<Date.parse(offeredAt)||civilDay(Date.parse(at))!==civilDay(Date.parse(offeredAt))||tailActive||!Number.isSafeInteger(turn)||turn<1||turn>histTurns.length||!Number.isSafeInteger(start)||!Number.isFinite(Date.parse(at)))throw new RequestInputError('invalid presentation receipt');
      const row=histTurns[turn-1],hits=actionableOccurrences(row.user,new Date(histMs[turn-1]).toISOString(),'Asia/Shanghai',at).filter(d=>d.span[0]===start);
      if(hits.length!==1)throw new RequestInputError('presentation date occurrence unavailable');
      const hit=hits[0],source=userSource(turn),cut=(await opened.session.recallPresentationSnapshot({scopeId:'main',now:at})).cut;
      preparedRequest=null;
      return opened.session.recordCognitionEvent({eventId,kind:'source_presented',reason:'trusted host confirmed actual presentation',cut,at,...source,start:hit.span[0],end:hit.span[1],quote:hit.quote,day:hit.day});
    }
    case 'close': await closeSession(); return {};
    default: throw new Error('unknown op: ' + req.op);
  }
}

function useSnapshot(input){
 if(opened)throw Error('snapshot runtime already initialized');
 snapshotOnly=true;snapshotProject=input.project??null;config=validateConfig(input.config);root=input.root;opened=input.opened;profile=input.profile;
 histTurns=input.turns;histMs=histTurns.map(t=>timestamp(t.time));histTexts=histTurns.map(fmtTurnText);
 histTemporal=histTurns.map((t,i)=>Number.isFinite(histMs[i])?parseTemporal(t.user,civilDay(histMs[i]),{reminderRegex}):[]);
 histSignals=histTurns.map(t=>{try{return slotSignals(String(t.user??'')).filter(s=>s.key&&s.attribute!==null);}catch{return [];}});
 tailTurns=input.tail??[];tailTemporal=tailTurns.map(t=>parseTemporal(t.user,civilDay(timestamp(t.time)),{reminderRegex}));
 catalog=input.catalog;userSource=input.userSource;semanticLedger=input.ledger??null;snapshotTopics=input.topics??[];snapshotIdentities=input.identityEvents??[];snapshotOrganization=input.organizationEvents??[];snapshotActivity={subjects:input.activitySubjects??[],conditions:input.activityConditions??[]};
 visibleLexical=new VisibleLexical(root);claimIndex=new ClaimIndex(root);
 workspaceCache={};knowledgeIndex=null;knowledgeVersion='';
}
// Benchmark adapter binds derived lines to the actual captured source catalogue.
// This is not a claim that the research SemanticLedger persists native anchors.
function benchmarkEvidence(result,eligible){
 const plan=structuredClone(result.deliveryPlan),needed=new Set(plan.selected.map(x=>x.turn));
 for(const sec of plan.knowledgePack?.sections??[])for(const l of sec.lines??[])for(const n of l.turns??[])needed.add(n);
 const refs=new Map(),sourceTexts=new Map(),entries=[];
 for(const n of needed){const t=histTurns[n-1];if(!t||t.turn!==n||!eligible?.has(n-1))continue;for(const role of ['user','assistant']){
  const text=t[role],ref={sourceId:canonicalSourceId({...profile.source,sourceKey:`history/${n}/${role}`}),sourceVersion:'v1',scopeId:'main',turn:n,role};
  if(typeof text!=='string'||!text.length||!catalog.has(sourceIdentity(ref)))continue;
  refs.set(n,[...(refs.get(n)??[]),ref]);sourceTexts.set(sourceIdentity(ref),text);entries.push({...ref,lengthUtf16:text.length});
 }}
 const snapshot={refs,sourceTexts,read:{}};
 for(const sec of plan.knowledgePack?.sections??[])sec.lines=sec.lines.map(l=>{const bound=bindDeliveryLine(snapshot,l,new Map());return bound?{...l,quoteEvidence:bound.quoteEvidence,sourceRefs:bound.sourceRefs,quoteEvidenceStatus:'verified'}:{...l,quoteEvidenceStatus:'unresolved'};});
 return {...result,deliveryPlan:plan,sourceManifest:{schema:'che.memory.benchmark.sources/v1',sourceNamespace:profile.source,entries}};
}
return {dispatch: async req=>{if(snapshotOnly&&!['prepare','retrieve'].includes(req.op))throw Error("read-only snapshot runtime");const eligible=preparedRequest?.eligible;const result=await dispatch(req);return !snapshotOnly&&req.op==='retrieve'&&result?.deliveryPlan?benchmarkEvidence(result,eligible):result;},useSnapshot};

}
