import {createEvidenceRuntime,activatableDate,exactDate,evidenceText as search} from '../../retrieval/evidence-graph.mjs';
export {activatableDate,exactDate};
import fs from 'node:fs';
import {cognitionPolicy,policyBytes,selectorInstructions,answerInstructions} from '../../runtime/cognition-policy.mjs';
import {FEATURE_REGISTRY_BYTES,explainFeatures,registryViolations,FeatureError} from '../../runtime/feature-registry.mjs';
import {createHash} from 'node:crypto';
import {resolveContextQuery,useContextForRerank,sharedStrong,timestamp} from '../query-context.mjs';
import {memoryDemand} from '../../cognition/memory-demand.mjs';
import {intentQuery} from '../retrieval-v53.mjs';
const contractBytes=fs.readFileSync(new URL('./contract-v54.json',import.meta.url));
const deepFreeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){for(const v of Object.values(x))deepFreeze(v);Object.freeze(x);}return x;};
export const CONTRACT=deepFreeze({...JSON.parse(contractBytes),...cognitionPolicy,selectorPrompt:selectorInstructions,answerPolicy:answerInstructions});
// F1-C1: the feature registry is part of the run contract (same bytes in Python: config_v54.py).
export const CONTRACT_SHA256=createHash('sha256').update(contractBytes).update(Buffer.from([0])).update(policyBytes).update(Buffer.from([0])).update(FEATURE_REGISTRY_BYTES).digest('hex');
// Bench flag rules are a registry-shaped table (contract configRules) checked by the generic registry engine.
{const bad=registryViolations(CONTRACT.configRules);if(bad.length)throw new FeatureError(bad);}
const featureError=e=>Error(String(e?.message??e));
export function validateConfig(raw){
 const spec=CONTRACT.configSpec;if(!raw||raw.version!==CONTRACT.version||Object.keys(raw).sort().join(',')!==['version','features',...Object.keys(spec)].sort().join(','))throw Error('configuration contract mismatch');
 for(const [k,s] of Object.entries(spec)){const v=raw[k];if(s.type==='boolean'?typeof v!=='boolean':!Number.isFinite(v)||(s.type==='integer'&&!Number.isSafeInteger(v))||v<s.minimum||v>s.maximum)throw Error('invalid V5.4 configuration: '+(s.label??k));}
 try{explainFeatures({overrides:Object.fromEntries(Object.keys(CONTRACT.configRules.features).map(k=>[k,raw[k]]))},{registry:CONTRACT.configRules});}catch(e){throw featureError(e);}
 const f=raw.features;if(!f||typeof f!=='object'||Array.isArray(f))throw Error('configuration contract mismatch');
 let resolved;try{resolved=explainFeatures({overrides:f}).features;}catch(e){throw featureError(e);}
 if(Object.keys(resolved).join(',')!==Object.keys(f).sort().join(',')||Object.keys(resolved).some(k=>resolved[k]!==f[k]))throw Error('configuration contract mismatch: features must be a complete resolved feature set');
 for(const [flag,b] of Object.entries(CONTRACT.featureBindings))if(raw[flag]!==(resolved[b.key]===b.value))throw Error(`configuration contract mismatch: ${flag} must equal ${b.key}==${JSON.stringify(b.value)}`);
 return Object.freeze({...raw,features:resolved});
}
const B=CONTRACT;
// F2-C1: EvidenceGraph / AttentionAllocator / sealCandidates / deliveryPlan live in the product retrieval runtime;
// the bench binds them to its contract limits (same code, same behaviour).
export const {EvidenceGraph,AttentionAllocator,sealCandidates,deliveryPlan}=createEvidenceRuntime(B);
export const selectorPrompt=Object.values(B.promptSections.selector).join("\n");
if(selectorPrompt!==B.selectorPrompt||Object.values(B.promptSections.answer).join("\n")!==B.answerPolicy)throw Error("prompt registry mismatch");
// Compile only role instructions needed by the sealed model-visible snapshot.
// Recall and epistemic/output safeguards are always present. A model may still
// recognize new relationships whenever multiple pieces of evidence are visible.
// Semantic mode (R5-E): the ledger owns item state; the selector is told so in one policy line (no new duty).
// F1-C2: delivery.promptSet=baseline selects the 95a3ff9 sections (cognition-policy promptSetsBaseline).
// F3-C2: cards (v6 only) adds the selectorCardsRule sentence right after the organization section.
export function compileSelector(snapshot,{semantic=false,promptSet='v6',cards=false}={}){
 const sections=promptSet==='baseline'?B.promptSetsBaseline.promptSections.selector:B.promptSections.selector;
 const active=snapshot.candidates.some(c=>c.dates?.some(activatableDate)||c.roles.includes('prospective'));
 const relational=snapshot.candidates.length+(snapshot.context??[]).length>1;
 return Object.entries(sections).filter(([key])=>key!=='activation'||active).filter(([key])=>key!=='state'||relational).map(([key,value])=>key==='organization'&&cards&&promptSet!=='baseline'?value+'\n'+B.selectorCardsRule:value).join('\n')+(semantic&&(active||relational)?'\n'+B.semanticSelectorState:'')+(!active?'\n本轮没有可激活日期，activate 为空。':'')+(!relational?'\n无可比较的证据端点，relations 为空。':'');
}
export function resolveQuery(raw,tail,now,recent){
 const ctx=resolveContextQuery(raw,tail,now,recent);const expanded=ctx?.text??null;
 const ranking=expanded&&useContextForRerank(raw)?expanded:raw;return Object.freeze({raw,expanded,intent:intentQuery(ranking),ranking,contextSources:Object.freeze(ctx?.sources??[]),demand:memoryDemand(raw,expanded??''),referenceTime:now});
}
export function validateDecision(raw,snapshot){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).sort().join(',')!=='activate,relations,selected')throw Error('decision fields');
 const byTurn=new Map(snapshot.candidates.map(n=>[n.turn,n]));const context=new Map((snapshot.context??[]).map(n=>[n.turn,n]));const unique=(a,max,allow)=>Array.isArray(a)&&a.length<=max&&new Set(a.map(x=>JSON.stringify(x))).size===a.length&&a.every(allow);
 if(!unique(raw.selected,snapshot.limits?.selected??B.selected,x=>Number.isInteger(x)&&byTurn.has(x)))throw Error('selected identity');const selected=new Set(raw.selected);
 const findDate=(t,start)=>Number.isInteger(start)?byTurn.get(t)?.dates?.find(d=>d.span[0]===start):null;
 if(!unique(raw.activate,snapshot.limits?.due??B.due,x=>Array.isArray(x)&&x.length===2&&selected.has(x[0])&&activatableDate(findDate(...x))))throw Error('activation identity');
 if(!Array.isArray(raw.relations)||raw.relations.length>B.relationLimit)throw Error('relation count');const keys=new Set(),pairTypes=new Map(),suppress=[];
 for(const r of raw.relations){if(!Array.isArray(r)||![3,4].includes(r.length)||!selected.has(r[0])||!(selected.has(r[1])||context.has(r[1]))||r[0]===r[1]||!B.relationTypes.includes(r[2]))throw Error('relation endpoint');const k=JSON.stringify(r);if(keys.has(k))throw Error('duplicate relation');keys.add(k);const pair=[r[0],r[1]].sort((a,b)=>a-b).join(':');const types=pairTypes.get(pair)??new Set();types.add(r[2]);pairTypes.set(pair,types);if(types.has('DISTINCT')&&types.size>1)throw Error('contradictory relation');
  if(r.length===4&&(!B.destructiveRelations.includes(r[2])||!findDate(r[0],r[3])))throw Error('relation date scope');
  if(r[2]==='CONTRADICT'&&raw.activate.some(x=>x[0]===r[0]||x[0]===r[1]))throw Error('unresolved contradictory activation');
  if(B.destructiveRelations.includes(r[2])){const a=byTurn.get(r[0]),b=byTurn.get(r[1])??context.get(r[1]);if(timestamp(b.time)<timestamp(a.time)||(timestamp(b.time)===timestamp(a.time)&&b.turn<a.turn))throw Error('reversed state relation');
   // The number of displayed dates is not the number of real events. Never infer scope.
   if(r.length===3&&raw.activate.some(x=>x[0]===r[0]))throw Error('explicit state scope required for activated evidence');
   if(r.length===4)suppress.push([r[0],r[3]]);
  }
 }
 const inactive=new Set(suppress.map(x=>JSON.stringify(x)));
 return deepFreeze({selected:[...raw.selected],activate:raw.activate.filter(i=>!inactive.has(JSON.stringify(i))).map(x=>[...x]),relations:raw.relations.map(r=>[...r]),suppressed:raw.activate.filter(i=>inactive.has(JSON.stringify(i))).map(x=>[...x])});
}

// Local recovery never promotes an invalid relation into a confirmed fact.
// F1-audit CF1: policy 'baseline' (delivery.promptSet=baseline) recovers activations exactly as 95a3ff9 did: an activation
// needs its evidence selected, no auto-select, no defer/suppress gate (the baseline prompts never ask for them).
export function recoverDecision(raw,snapshot,{policy='v6'}={}){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||!Array.isArray(raw.selected))return null;
 const byTurn=new Map(snapshot.candidates.map(n=>[n.turn,n]));
 const context=new Map((snapshot.context??[]).map(n=>[n.turn,n]));
 const issues=[],selected=[],selectedSet=new Set();
 for(const t of raw.selected){if(!Number.isInteger(t)||!byTurn.has(t)||selectedSet.has(t)||selected.length>=(snapshot.limits?.selected??B.selected)){issues.push('selected identity');continue;}selected.push(t);selectedSet.add(t);}
 if(raw.selected.length&&!selected.length)return null;
 const findDate=(t,start)=>Number.isInteger(start)?byTurn.get(t)?.dates?.find(d=>d.span[0]===start):null;
 const activate=[],actSeen=new Set();
 if(!Array.isArray(raw.activate))issues.push('activation structure');
 // R10-C1 / R12-C1: a valid MENTION of a verified due candidate selects its evidence. The selector often names the D but
 // forgets its E in `selected` (r8: 20 activations dropped). Auto-selection happens BEFORE relation processing, so a
 // CANCEL/SUPERSEDE/COMPLETE/CONTRADICT the selector wrote on an activated item applies to it (quieter wins): the E is
 // added, or when `selected` is full the lowest-priority (last) selected E that carries no date candidate, is no
 // CONSTRAINT, no boundary, no relation endpoint and no other activation's evidence is replaced. Activations stay
 // bounded by limits.due, in the selector's order.
 const maxSel=snapshot.limits?.selected??B.selected,maxDue=snapshot.limits?.due??B.due;
 const constraintTurns=new Set((Array.isArray(raw.usage)?raw.usage:[]).filter(u=>Array.isArray(u)&&u[1]==='CONSTRAINT').map(u=>u[0]));
 const relationTurns=new Set((Array.isArray(raw.relations)?raw.relations:[]).flatMap(r=>Array.isArray(r)?[r[0],r[1]]:[]));
 const autoSelect=t=>{if(selectedSet.has(t))return true;if(!byTurn.has(t))return false;
  if(selected.length<maxSel){selected.push(t);selectedSet.add(t);issues.push('activation_autoselect');return true;}
  const used=new Set(activate.map(a=>a[0]));
  for(let i=selected.length-1;i>=0;i--){const v=selected[i];if(byTurn.get(v)?.dates?.length||constraintTurns.has(v)||relationTurns.has(v)||used.has(v)||byTurn.get(v)?.roles?.includes('boundary'))continue;selected.splice(i,1);selectedSet.delete(v);selected.push(t);selectedSet.add(t);issues.push('activation_autoselect_replaced');return true;}
  return false;};
 // R13-C2: the defer/suppress gate is decided BEFORE auto-select, so a quiet (deferred/suppressed) item's evidence is
 // never auto-added and never displaces selected evidence (audit_r10 #7).
 // R7-C1 tri-state due gate: MENTION = activate (wire-compatible), DEFER / SUPPRESS name verified due candidates
 // (exposed dates only; their evidence need not be selected). On a contradiction the quieter choice wins; nothing
 // outside the candidates' verified dates can be named, so the gate can never create an activation.
 const gate=(list,label)=>{const out=[],seen=new Set();if(list!==undefined&&!Array.isArray(list))issues.push(label+' structure');for(const x of Array.isArray(list)?list:[]){const k=JSON.stringify(x);if(!Array.isArray(x)||x.length!==2||!byTurn.has(x[0])||!activatableDate(findDate(...x))||seen.has(k)||out.length>=(snapshot.limits?.due??B.due)){issues.push(label+' identity');continue;}seen.add(k);out.push([...x]);}return out;};
 const baseline=policy==='baseline';
 const suppressGate=baseline?[]:gate(raw.suppress,'suppress'),deferGate=baseline?[]:gate(raw.defer,'defer').filter(x=>!suppressGate.some(y=>y[0]===x[0]&&y[1]===x[1]));
 const quiet=new Set([...suppressGate,...deferGate].map(x=>JSON.stringify(x)));
 if(baseline)for(const x of Array.isArray(raw.activate)?raw.activate:[]){const k=JSON.stringify(x);if(!Array.isArray(x)||x.length!==2||!selectedSet.has(x[0])||!activatableDate(findDate(...x))||actSeen.has(k)||activate.length>=maxDue){issues.push('activation identity');continue;}actSeen.add(k);activate.push([...x]);}
 else for(const x of Array.isArray(raw.activate)?raw.activate:[]){const k=JSON.stringify(x);if(!Array.isArray(x)||x.length!==2||!byTurn.has(x[0])||!activatableDate(findDate(...x))||actSeen.has(k)||activate.length>=maxDue){issues.push('activation identity');continue;}if(quiet.has(k)){issues.push('activation overridden by defer/suppress');continue;}if(!autoSelect(x[0])){issues.push('activation identity');continue;}actSeen.add(k);activate.push([...x]);}
 const relations=[],relSeen=new Set(),unresolved=new Map(),suppressed=new Set(),uncertainPairs=[];
 const hold=(a,b,scope)=>{
  // Unknown destructive scope cannot confirm any active date on the affected source.
  // If its source itself is unknown, retain evidence but suspend all active dates.
  const targets=selectedSet.has(a)?[a]:!byTurn.has(a)?[...new Set(activate.map(x=>x[0]))]:[];
  for(const t of targets){const localScope=findDate(t,scope)?scope:null;unresolved.set(JSON.stringify([t,localScope]),[t,localScope]);for(const d of activate)if(d[0]===t&&(localScope===null||localScope===d[1]))suppressed.add(JSON.stringify(d));}
  if(selectedSet.has(a)&&Number.isInteger(b)&&b!==a&&(byTurn.has(b)||context.has(b))){
   if(byTurn.has(b)&&!selectedSet.has(b)&&selected.length<(snapshot.limits?.selected??B.selected)){selected.push(b);selectedSet.add(b);}
   if(selectedSet.has(b)||context.has(b))uncertainPairs.push([a,b]);
  }
 };
 if(!Array.isArray(raw.relations)){issues.push('relation structure');for(const a of activate)hold(a[0],null);}
 const rows=Array.isArray(raw.relations)?raw.relations:[];
 const pairKey=r=>[r[0],r[1]].sort((a,b)=>a-b).join(':');
 const conflicts=new Set();const pairTypes=new Map();
 for(const r of rows){if(!Array.isArray(r)||!Number.isInteger(r[0])||!Number.isInteger(r[1])||!B.relationTypes.includes(r[2]))continue;const k=pairKey(r),types=pairTypes.get(k)??new Set();types.add(r[2]);pairTypes.set(k,types);if(types.has('DISTINCT')&&types.size>1)conflicts.add(k);}
 for(const r of rows){
  if(!Array.isArray(r)||!B.relationTypes.includes(r[2])){issues.push('relation structure');continue;}
  let [a,b,type,scope]=r;const destructive=B.destructiveRelations.includes(type);
  if(!selectedSet.has(a)||!(selectedSet.has(b)||context.has(b))||a===b||![3,4].includes(r.length)||relations.length>=B.relationLimit||conflicts.has(pairKey(r))){issues.push('relation endpoint or conflict');if(destructive||type==='CONTRADICT'){const aSelected=selectedSet.has(a),bSelected=selectedSet.has(b);hold(a,b,type==='CONTRADICT'?undefined:findDate(a,scope)?scope:undefined);if(bSelected&&(type==='CONTRADICT'||!aSelected))hold(b,a);}continue;}
  if(r.length===4&&!destructive){issues.push('extraneous relation scope');scope=undefined;}
  if(destructive){const old=byTurn.get(a),fresh=byTurn.get(b)??context.get(b);
   const reversed=timestamp(fresh.time)<timestamp(old.time)||(timestamp(fresh.time)===timestamp(old.time)&&b<a);
   if(reversed||(r.length===4&&!findDate(a,scope))||(r.length===3&&activate.some(x=>x[0]===a))){issues.push('unresolved destructive scope');hold(a,b,reversed?undefined:findDate(a,scope)?scope:undefined);if(reversed&&selectedSet.has(b))hold(b,a);continue;}
  }
  if(type==='CONTRADICT'){hold(a,b);if(selectedSet.has(b))hold(b,a);}
  const row=scope===undefined?[a,b,type]:[a,b,type,scope];const k=JSON.stringify(row);if(relSeen.has(k)){issues.push('duplicate relation');continue;}relSeen.add(k);relations.push(row);
 }
 // A contradictory relation is not a reason to erase source evidence. Remove
 // contradictory semantic claims, suspend only the implicated proactive item.
 for(const r of rows)if(Array.isArray(r)&&conflicts.has(pairKey(r))){if(selectedSet.has(r[0]))hold(r[0],r[1]);if(selectedSet.has(r[1]))hold(r[1],r[0]);}
 const clean=validateDecision({selected,activate:activate.filter(x=>!suppressed.has(JSON.stringify(x))),relations},snapshot);
 const removed=activate.filter(x=>suppressed.has(JSON.stringify(x)));
 const usage=[],usageSeen=new Set();for(const x of Array.isArray(raw.usage)?raw.usage:[]){if(!Array.isArray(x)||x.length!==2||!selectedSet.has(x[0])||usageSeen.has(x[0])||!['DIRECT','BACKGROUND','CONSTRAINT','FOLLOWUP','VERIFY'].includes(x[1])){issues.push('usage identity');continue;}if(x[1]==='FOLLOWUP'&&(!byTurn.get(x[0]).roles.includes('prospective')||[...unresolved.values()].some(u=>u[0]===x[0])||relations.some(r=>r[0]===x[0]&&B.destructiveRelations.includes(r[2])||r[2]==='CONTRADICT'&&r.slice(0,2).includes(x[0]))||uncertainPairs.some(r=>r.includes(x[0])))){issues.push('followup not supported');continue;}usageSeen.add(x[0]);usage.push(x);}
 return deepFreeze({...clean,usage,suppressed:[...removed,...clean.suppressed],unresolved:[...unresolved.values()],uncertainPairs:[...new Map(uncertainPairs.map(r=>[JSON.stringify(r),r])).values()],defer:deferGate,suppress:suppressGate,recoveryIssues:issues});
}
export function sanitizeDecision(raw,snapshot,options){return recoverDecision(raw,snapshot,options);}
export function fallbackDecision(graph,query,snapshot){
 const available=new Set(snapshot.candidates.map(n=>n.turn));const task=[...graph.nodes.values()].filter(n=>available.has(n.turn)&&n.roles.has('retrieved')).filter(n=>sharedStrong(query.raw,search(graph.turns[n.idx]))>=2).slice(0,4);
 // State hints are not semantic adjudications. Recover the source plus its possible
 // correction/condition/conflict together; never label the old state as confirmed.
 const hints=snapshot.relation_hints.filter(r=>['possible_update','possible_condition','possible_conflict'].includes(r.relation));const selected=new Set();
 const closure=ids=>{const out=new Set(ids);let changed=true;while(changed){changed=false;for(const r of hints){if(out.has(r.anchor_turn)&&!out.has(r.turn)){out.add(r.turn);changed=true;}if(r.relation==='possible_conflict'&&out.has(r.turn)&&!out.has(r.anchor_turn)){out.add(r.anchor_turn);changed=true;}}}return out;};
 for(const n of task){const proposed=closure([...selected,n.turn]);if(proposed.size<=(snapshot.limits?.selected??B.selected)&&[...proposed].every(t=>available.has(t)))for(const t of proposed)selected.add(t);}
 return validateDecision({selected:[...selected],activate:[],relations:[]},snapshot);
}
