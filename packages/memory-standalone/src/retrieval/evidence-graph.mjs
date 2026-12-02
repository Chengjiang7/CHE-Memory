// [V6 ARCH-NOTE] 检索时的临时证据图；用于关联与交付，不等同于已提交的语义关系或依赖图。
// F2-C1 (W4): the evidence graph, attention allocator, sealed candidate snapshot and delivery plan of the Champion
// retrieval pipeline, split out of bench22_adapter/cognition_v54.mjs (one retrieval runtime). Code unchanged except that
// the contract limits (formerly the bench contract `B`) are injected: createEvidenceRuntime(limits) binds them.
// AttentionAllocator option exactDates (default true): the R8 exact/vague mark on date candidates; the baseline prompt
// set (95a3ff9) has no such field, so the bench turns it off for delivery.promptSet=baseline (F1-audit CF1).
import {isDeepStrictEqual} from 'node:util';
import {chooseEviction,optimizeIndependentEvidence} from './evidence-value.mjs';
import {timestamp} from './query-context.mjs';
import {identityCodec} from './identity-codec.mjs';
import {previewTemporalTurn} from './preview-v53.mjs';
export const deepFreeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){for(const v of Object.values(x))deepFreeze(v);Object.freeze(x);}return x;};
export const role=n=>n.roles.has('due_anchor')?'due_anchor':n.roles.has('retrieved')?'retrieved':n.roles.has('state_candidate')?'state_candidate':n.roles.has('related')?'related':n.roles.has('collection')?'collection':'recent_anchor';
export const evidenceText=t=>`${t.user??''}\n${t.assistant??''}`;
// Only this projection defines model-visible temporal metadata. The snapshot
// must preserve all these fields, not just the source span and displayed day.
export const dateFields=['rawText','span','spanUnit','targetDate','matchedDay','recurrence','referenceDay','ambiguous','referenceAmbiguous','negated','completed','uncertain','roleHint'];
export const activatableDate=d=>!!d&&!d.referenceAmbiguous&&!d.ambiguous&&!d.negated&&!d.completed&&d.roleHint!=='previous';
// R8-C5: an exact due date names one calendar day (11月8日, 周日, 明天); a vague one names a window or an approximation
// (周末, 月底, 下旬, 过两天, 这几天). Exact verified candidates default to MENTION, vague ones to DEFER (selector policy).
const VAGUE_KINDS=new Set(['weekend','monthEnd','monthStart','yearEnd','yearStart']);
const VAGUE_TEXT=/周末|月底|月初|月中|上旬|中旬|下旬|年底|年初|这几天|过几天|过两天|过些天|改天|回头|近期|最近|过阵子/u;
// R10-C2: the parser's clause-level `uncertain` (要不要/是不是 modifying the action) does not make the DATE vague.
// R9-C3: an approximator next to the span (左右/大概/前后/或/期间/上下/差不多/之间) also makes the date vague; `source` is
// the text the span indexes (the user's turn), scanned 4 code units either side of the span.
const APPROX=/左右|大概|大约|前后|或|期间|上下|差不多|之间|可能|也许|如果|假如|不确定/u;
export const exactDate=(d,source='')=>{
 if(!d||(typeof d.rangeEnd==='string'&&d.rangeEnd!==d.targetDate)||VAGUE_KINDS.has(d.kind)||VAGUE_TEXT.test(String(d.rawText??'')))return false;
 const sp=Array.isArray(d.span)?d.span:null;
 if(sp&&typeof source==='string'&&source){const near=source.slice(Math.max(0,sp[0]-4),sp[1]+4);if(APPROX.test(near))return false;}
 return true;
};
export const modelDateView=r=>Object.fromEntries(dateFields.filter(k=>r[k]!==undefined).map(k=>[k,r[k]]));


/** Contract limits the runtime needs (bench: contract-v54.json). Every key is required. */
export const EVIDENCE_LIMIT_KEYS=Object.freeze(['candidate', 'protect', 'previewBytes', 'candidateBytes', 'dueBytes', 'complexBytes', 'candidatePayloadBytes', 'edgeLimit', 'selected', 'due', 'maxDatesPerNode', 'decisionPlanVersion']);
export function createEvidenceRuntime(limits){
 const missing=EVIDENCE_LIMIT_KEYS.filter(k=>limits?.[k]===undefined);if(missing.length)throw Error('evidence runtime limits missing: '+missing.join(','));
 const L=Object.freeze(Object.fromEntries(EVIDENCE_LIMIT_KEYS.map(k=>[k,limits[k]])));
 // Stable history index is internal; stable turn number is the sole external identity.
 class EvidenceGraph{
  constructor(turns,eligible){this.turns=turns;this.eligible=eligible;this.nodes=new Map();this.edges=new Map();}
  add(idx,role,extra={}){if(!this.eligible.has(idx))throw Error('invisible evidence');if(Object.keys(extra).some(k=>k!=='dates'))throw Error('invalid evidence node metadata');let n=this.nodes.get(idx);if(!n){const t=this.turns[idx];n={idx,turn:t.turn,time:t.time,roles:new Set()};this.nodes.set(idx,n);}if(extra.dates!==undefined){if(!Array.isArray(extra.dates))throw Error('invalid evidence dates');n.dates=deepFreeze(structuredClone(extra.dates));}n.roles.add(role);return n;}
  remove(idx){this.nodes.delete(idx);for(const [k,r] of this.edges)if(r.anchor===idx||r.idx===idx)this.edges.delete(k);}
  relate(anchor,idx,relation){if(anchor===idx||!this.nodes.has(anchor)||!this.nodes.has(idx))return false;const key=JSON.stringify([anchor,idx,relation]);if(!this.edges.has(key)&&this.edges.size>=L.edgeLimit)return false;this.edges.set(key,{anchor,idx,relation});return true;}
  links(){return [...this.edges.values()].map(e=>({anchor_turn:this.turns[e.anchor].turn,turn:this.turns[e.idx].turn,relation:e.relation}));}
  assert(){for(const [idx,n] of this.nodes){if(!this.eligible.has(idx)||n.idx!==idx||n.turn!==this.turns[idx].turn||n.time!==this.turns[idx].time||!n.roles.size)throw Error('node identity invariant');}for(const e of this.edges.values())if(!this.nodes.has(e.idx)||!this.nodes.has(e.anchor))throw Error('edge endpoint invariant');}
 }
 class AttentionAllocator{
  constructor(graph,query,{max=L.candidate,protect=L.protect,previewBytes=L.previewBytes,candidateBytes=L.candidateBytes,compact=false,exactDates=true}={}){Object.assign(this,{graph,query,max,protect,previewBytes,candidateBytes,compact,exactDates});this.protected=new Set();this.events=[];this.neutralProposals=new Map();this.focusQueries=new Map();this.itemNotes=new Map();}
  admit(idx,r,extra={},anchors=[]){const g=this.graph;if((r==='retrieved'||r==='recent_anchor')&&!anchors.length&&!extra.dates?.length&&g.eligible.has(idx)){const prior=this.neutralProposals.get(idx)??{idx,roles:new Set()};prior.roles.add(r);this.neutralProposals.set(idx,prior);}if(g.nodes.has(idx)){g.add(idx,r,extra);return true;}if(!g.eligible.has(idx))return false;
   if(g.nodes.size>=this.max){const evict=chooseEviction(g,idx,r,this.protected,anchors,this.query.ranking);if(!evict){this.events.push({turn:g.turns[idx].turn,role:r,action:'rejected'});return false;}g.remove(evict.idx);this.events.push({turn:evict.turn,role:r,action:'replaced'});}
   g.add(idx,r,extra);this.events.push({turn:g.turns[idx].turn,role:r,action:'added'});return true;}
  optimizeIndependent(){const g=this.graph,result=optimizeIndependentEvidence(g,this.neutralProposals,this.protected,this.query.ranking);for(const idx of result.removed){this.events.push({turn:g.turns[idx].turn,action:'set_optimized_removed'});g.remove(idx);}for(const n of result.added){for(const r of n.roles)g.add(n.idx,r);this.events.push({turn:g.turns[n.idx].turn,action:'set_optimized_added'});}g.assert();return result;}
  primary(ids){for(const [i,idx] of ids.entries()){this.admit(idx,'retrieved');if(i<this.protect)this.protected.add(idx);}}
  preview(nowDay){const g=this.graph;g.assert();const rows=[...g.nodes.values()].map(n=>{const r=role(n),due=n.dates?.length>0,anchors=[...g.edges.values()].filter(e=>e.idx===n.idx).map(e=>e.anchor);const focus=n.dates?.[0];const opts={badge:due?`[日期候选：匹配今日 ${nowDay}，事项状态由筛选判断]\n`:'',anchor:anchors.map(i=>evidenceText(g.turns[i])).join(' '),state:n.roles.has('state_candidate')||n.roles.has('boundary'),due,dateFocus:focus?.rawText??'',dateSpan:focus?.span??null};const budget=due?L.dueBytes:n.roles.size>1||r==='state_candidate'||r==='related'||n.roles.has('boundary')||n.roles.has('prospective')?L.complexBytes:this.compact?540:this.previewBytes;return {n,opts,budget};});
  const render=x=>{const p=previewTemporalTurn(g.turns[x.n.idx],this.focusQueries.get(x.n.idx)??this.query.ranking,x.budget,x.opts,x.n.dates??[]);x.shown=p.dates;x.userComplete=p.userComplete;x.dateMarkers=p.dateMarkers;return p.text;};
  for(const x of rows)x.text=render(x);let total=rows.reduce((n,x)=>n+Buffer.byteLength(x.text),0);
  // All candidate types obey the same byte budget; shorten ordinary unprotected items first.
  const order=[...rows].reverse().sort((a,b)=>Number(this.protected.has(a.n.idx)||a.opts.due||a.opts.state)-Number(this.protected.has(b.n.idx)||b.opts.due||b.opts.state));
  for(const x of order){if(total<=this.candidateBytes)break;const old=Buffer.byteLength(x.text);x.budget=Math.max(360,old-(total-this.candidateBytes));if(x.budget>=old)continue;x.text=render(x);total+=Buffer.byteLength(x.text)-old;}
  if(total>this.candidateBytes)throw Error('candidate byte budget invariant');
  const list=()=>rows.map(({n,text,shown,userComplete,dateMarkers})=>{const live=(shown??[]).filter(activatableDate),src=String(g.turns[n.idx]?.user??'');return {turn:n.turn,time:n.time,roles:[...n.roles],text,userComplete,dateMarkers,...(shown?.length?{dates:shown.map(modelDateView)}:{}),...(this.exactDates&&live.length?{exact:live.every(d=>exactDate(d,src))}:{}),...(this.itemNotes.has(n.idx)?{item:this.itemNotes.get(n.idx)}:{})};});
  const payloadSize=()=>{const snapshot={candidates:list(),context:[],relation_hints:g.links()};const wire=identityCodec(snapshot);return Math.max(Buffer.byteLength(JSON.stringify({candidates:snapshot.candidates,relation_hints:snapshot.relation_hints})),Buffer.byteLength(JSON.stringify({candidates:wire.candidates,relation_hints:wire.relation_hints})));};
  // JSON escaping may expand original bytes. Reduce previews first, then remove only
  // lower priority candidates if a pathological input still exceeds the wire budget.
  for(const x of order){if(payloadSize()<=L.candidatePayloadBytes)break;x.budget=Math.min(x.budget,360);x.text=render(x);}
  while(payloadSize()>L.candidatePayloadBytes&&rows.length){const x=[...order].find(x=>rows.includes(x)&&!this.protected.has(x.n.idx))??rows.at(-1);g.remove(x.n.idx);rows.splice(rows.indexOf(x),1);this.events.push({turn:x.n.turn,action:'wire_budget_omitted'});}
  g.assert();return {total:rows.reduce((a,x)=>a+Buffer.byteLength(x.text),0),listed:list()};}

 }
 // Seal exactly what the model sees. The graph remains retrieval evidence, never a mutable
 // substitute for the serialized candidate contract. Only exposed dates have decision scope.
 function sealCandidates(graph,listed,day,context=[],limits={selected:L.selected,due:L.due}){
  if(!Number.isSafeInteger(limits.selected)||limits.selected<0||limits.selected>L.selected||!Number.isSafeInteger(limits.due)||limits.due<0||limits.due>L.due)throw Error("invalid request budget");
  graph.assert();const rows=structuredClone(listed),byTurn=new Map([...graph.nodes.values()].map(n=>[n.turn,n]));
  if(new Set(rows.map(x=>x.turn)).size!==rows.length||rows.length!==graph.nodes.size)throw Error('candidate snapshot identity');
  for(const row of rows){const n=byTurn.get(row.turn);if(!n||row.time!==n.time||row.roles.length!==n.roles.size||new Set(row.roles).size!==row.roles.length||row.roles.some(r=>!n.roles.has(r)))throw Error('candidate snapshot source');
   const ds=row.dates??[];if(ds.length>L.maxDatesPerNode||new Set(ds.map(d=>d.span[0])).size!==ds.length)throw Error('candidate snapshot date identity');
   for(const r of ds){const actual=n.dates?.find(d=>d.span[0]===r.span[0]&&d.span[1]===r.span[1]);if(!actual||actual.matchedDay!==day||!isDeepStrictEqual(modelDateView(actual),r))throw Error('candidate snapshot date');}
  }
  const current=structuredClone(context);const seen=new Set(rows.map(x=>x.turn));for(const r of current){if(!Number.isSafeInteger(r.turn)||seen.has(r.turn)||!Number.isFinite(timestamp(r.time))||typeof r.text!=='string')throw Error('context snapshot identity');seen.add(r.turn);}
  return deepFreeze({day,candidates:rows,context:current,relation_hints:graph.links(),limits:{selected:limits.selected,due:limits.due}});
 }
 // The execution plane is independent of logs: a compiler consumes only this sealed plan.
 function deliveryPlan(snapshot,decision,temporal={},fallback=false,tieredMemory=null,hubPage=null,knowledgePack=null){
  const byTurn=new Map(snapshot.candidates.map(n=>[n.turn,n]));
  const selected=decision.selected.map(t=>({turn:t,dates:structuredClone(byTurn.get(t).dates??[])}));
  const ids=new Set(decision.selected);const fallbackHints=fallback?snapshot.relation_hints.filter(r=>ids.has(r.anchor_turn)&&ids.has(r.turn)&&['possible_update','possible_condition','possible_conflict'].includes(r.relation)):[];
  return deepFreeze({version:L.decisionPlanVersion,day:snapshot.day,selected,contextTurns:(snapshot.context??[]).map(t=>t.turn),activate:decision.activate,relations:decision.relations,proofs:structuredClone(temporal),mode:fallback?'fallback':'adjudicated',fallbackHints,...(snapshot.limits?{limits:snapshot.limits}:{}),...(decision.usage?.length?{usage:decision.usage}:{}),...(decision.activate.some(a=>typeof byTurn.get(a[0])?.item==='string'&&byTurn.get(a[0]).item)?{dueItems:Object.fromEntries(decision.activate.filter(a=>typeof byTurn.get(a[0])?.item==='string'&&byTurn.get(a[0]).item).map(a=>[String(a[0]),byTurn.get(a[0]).item]))}:{}),...((decision.defer??[]).some(x=>ids.has(x[0]))?{defer:decision.defer.filter(x=>ids.has(x[0])).map(x=>[...x])}:{}),...(decision.unresolved?.length?{unresolved:[...decision.unresolved],uncertainPairs:decision.uncertainPairs??[]}:{}),...(tieredMemory&&(tieredMemory.daily?.length||tieredMemory.archive?.length)?{tieredMemory}:{}),...(hubPage?.rows?.length?{hubPage}:{}),...((knowledgePack?.sections?.length||knowledgePack?.coverage?.complete===false)?{knowledgePack:{sections:knowledgePack.sections,...(knowledgePack.coverage?{coverage:knowledgePack.coverage}:{}),...(Array.isArray(knowledgePack.selectedCards)?{selectedCards:[...knowledgePack.selectedCards]}:{})}}:{})});
 }
 return Object.freeze({EvidenceGraph,AttentionAllocator,sealCandidates,deliveryPlan,limits:L});
}
