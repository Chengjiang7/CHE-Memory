// [V6 ARCH-NOTE] Dependency graph is a derived, typed computation plan, not a second ledger.
// Semantic associations and pinned historical references are visible but never automatic invalidation edges.
import {createHash} from 'node:crypto';
import {cognitiveState} from './knowledge-state.mjs';
import {createDependencyIndex,CURRENT_DEPENDENCY_SCHEMA,inferenceInputs} from './dependency-versions.mjs';
const arr=x=>Array.isArray(x)?x:[];
const unique=xs=>[...new Set(xs.filter(x=>typeof x==='string'&&x))].sort();
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const memberIds=r=>arr(r?.members??r?.objectIds??r?.objects??r?.entries).map(x=>typeof x==='string'?x:x?.id);
const edges=(kind,ids,type='derived')=>unique(ids).map(id=>({key:kind+':'+id,type,propagate:!['association','pinned_version','history'].includes(type)}));
const typedInputs=set=>[...edges('object',set.required,'support'),...edges('object',set.counterexamples,'counterexample'),...edges('object',set.context,'context')];
const cache=new WeakMap();
// Each output version incorporates the versions of its actual semantic inputs,
// not unrelated graph neighbors. A cache is reused only for equal complete input signatures.
export function cognitiveDependencies(view,{previous,metrics}={}){
 const nodes=new Map(),add=(kind,id,value,inputs,policy,status='current',supportSets)=>{if(typeof id!=='string'||!id)return;const key=kind+':'+id;const es=[...new Map(inputs.map(e=>[e.key+'|'+e.type,e])).values()].sort((a,b)=>a.key.localeCompare(b.key)||a.type.localeCompare(b.type));nodes.set(key,{key,kind,id,value,edges:es,depends:unique(es.map(e=>e.key)),policy,status,...(supportSets?{supportSets}:{})});};
 const branches=arr(view.noteBranches),byId=new Map(arr(view.objects).map(o=>[o.id,o])),versions=createDependencyIndex(view,{version:CURRENT_DEPENDENCY_SCHEMA})([...byId.keys()]);
 for(const v of versions){const o=byId.get(v.id);add('object',v.id,v,edges('object',[o.versionOf],'history'),'recompute',o.identityUncertain?'ambiguous':v.status);}
 for(const l of arr(view.links??view.relations))add('relation',l.id??`${l.from}:${l.rel}:${l.to}`,l,[...edges('object',[l.from,l.to],'endpoint'),...edges('object',arr(l.support),'support')],l.confidence==='explicit'?'recompute':'revalidate',cognitiveState(l,'links').support);
 for(const r of arr(view.states))add('state',r.id??`${r.target}:${r.quoteTurn}`,r,edges('object',[r.target],'endpoint'),r.confidence==='inferred'?'revalidate':'recompute',cognitiveState(r,'states').support);
 const byTurn=new Map();for(const o of arr(view.objects))for(const n of [...arr(o.turns),o.quoteTurn].filter(Number.isSafeInteger)){if(!byTurn.has(n))byTurn.set(n,new Set());byTurn.get(n).add(o.id);}
 for(const [kind,rows] of [['alias',view.aliases],['possibleAlias',view.possibleAliases]])for(const a of arr(rows))add(kind,a.id??`${a.entity}:${a.alias}:${a.quoteTurn}`,a,edges('object',[...(byTurn.get(a.quoteTurn)??[])],'context'),kind==='alias'?'recompute':'revalidate',cognitiveState(a,kind==='alias'?'aliases':'possibleAliases').support);
 for(const r of arr(view.identityReviews))add('identity',r.surface,[r.groups,r.pending,r.history],edges('object',[...arr(r.pending),...arr(r.groups).flatMap(memberIds)],'support'),'owner_review',arr(r.pending).length?'ambiguous':'current');
 for(const [kind,rows,type] of [['identityCandidate',view.identityCandidates,'identity_candidate'],['relationCandidate',view.relationCandidates,'relation_candidate'],['experience',view.experiences,'experience']])for(const r of arr(rows)){
  const required=type==='identity_candidate'?arr(r.identities).flatMap(memberIds):type==='relation_candidate'?[r.from,r.to,...arr(r.support)]:memberIds(r),set=inferenceInputs(view,{...r,type},required);
  const c=cognitiveState(r,kind==='identityCandidate'?'identityCandidates':kind==='relationCandidate'?'relationCandidates':'experiences');add(kind,r.id,r,typedInputs(set),'revalidate',c.support==='needs_review'?'needs_review':c.support==='unsupported'?'unsupported':r.status??'candidate',[set.required]);}
 const reviewByTopic=new Map(arr(view.reviewCatalog).filter(r=>r.kind==='topic').map(r=>[r.target,r]));
 for(const t of arr(view.topics)){const review=reviewByTopic.get(t.id),c=cognitiveState(t,'topics'),inputs=review?.inputSet?typedInputs(review.inputSet):edges('object',[...arr(t.members),...arr(t.anchors)],'support');add('topic',t.id,t,[...inputs,...edges('topic',[t.parent,...arr(t.related)],'association'),...edges('topic',[t.redirect,...arr(t.splitInto)],'history')],review||c.support==='needs_review'?'revalidate':'owner_review',c.support==='needs_review'?'needs_review':c.support==='unsupported'?'unsupported':t.status??'current');}
 for(const g of arr(view.groups))add('group',g.id,g,[...edges('object',memberIds(g)),...edges('relation',arr(g.relationRefs).map(r=>r.id)),...edges('topic',arr(g.topicRefs)),...edges('group',[g.redirect,...arr(g.splitInto)],'history')],'recompute',g.status??'current');
 for(const b of branches)add('branch',b.id,b,[...edges('object',memberIds(b),'pinned_version'),...edges('branchVersion',[b.head],'pinned_version')],'recompute');
 for(const v of arr(view.noteVersions))add('branchVersion',v.id,v,[...edges('object',[...memberIds(v),...arr(v.affected)],'pinned_version'),...edges('branchVersion',arr(v.parents),'pinned_version')],'immutable');
 for(const e of arr(view.entities))add('entity',e.id,e,edges('object',memberIds(e)),'recompute');
 for(const a of arr(view.accounts))add('account',a.id,a,edges('object',[a.id,...arr(a.repayments).map(x=>typeof x==='string'?x:x?.id)]),'recompute');
 for(const r of arr(view.reviewCatalog))add('review',r.target,[r.revision,r.status,r.settledParts],r.inputSet?typedInputs(r.inputSet):edges('object',r.memberIds,'support'),'revalidate',r.status);
 const prior=cache.get(previous),next=new Map(),computed=new Map(),visiting=new Set(),cycles=new Set();let reused=0,recomputed=0;
 const resolve=key=>{if(computed.has(key))return computed.get(key);const n=nodes.get(key);if(!n)return null;if(visiting.has(key)){cycles.add(key);return null;}visiting.add(key);
  const {value,...row}=n,inputs=n.edges.filter(e=>e.propagate).map(e=>[e.key,e.type,resolve(e.key)?.revision??null]);visiting.delete(key);
  const signature=JSON.stringify([row,value,inputs]);const old=prior?.get(key);let result;
  if(old?.signature===signature){result=old.row;reused++;}else{result={...row,revision:hash(signature)};recomputed++;}computed.set(key,result);next.set(key,{signature,row:result});return result;};
 const rows=[...nodes.keys()].sort((a,b)=>a.localeCompare(b)).map(resolve);const result={rows:structuredClone(rows),missing:rows.flatMap(r=>r.edges.filter(d=>!nodes.has(d.key)).map(d=>({key:r.key,dependency:d.key,type:d.type}))),cycles:[...cycles].sort()};cache.set(result,next);if(metrics)Object.assign(metrics,{reused,recomputed,total:rows.length});return result;
}
// Mark direct consumers for checking, but propagate past a deterministic node only
// when its actual output revision changed. Associations/pinned parents are not triggers.
export function changedDependencies(before,after){const a=new Map(before.rows.map(r=>[r.key,r])),b=new Map(after.rows.map(r=>[r.key,r])),reverse=new Map();for(const r of [...a.values(),...b.values()])for(const d of r.edges??r.depends.map(key=>({key,propagate:true}))){if(!d.propagate)continue;if(!reverse.has(d.key))reverse.set(d.key,new Set());reverse.get(d.key).add(r.key);}
 const changed=new Set([...new Set([...a.keys(),...b.keys()])].filter(k=>a.get(k)?.revision!==b.get(k)?.revision||JSON.stringify(a.get(k)?.edges??a.get(k)?.depends)!==JSON.stringify(b.get(k)?.edges??b.get(k)?.depends))),affected=new Set(changed);for(const k of changed)for(const child of reverse.get(k)??[])affected.add(child);
 return {changed:[...changed].sort(),affected:[...affected].sort().map(k=>({key:k,policy:(b.get(k)??a.get(k)).policy,status:b.has(k)?b.get(k).status:'unavailable',changed:changed.has(k)}))};}
