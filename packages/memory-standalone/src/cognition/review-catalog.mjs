// [V6 ARCH-NOTE] 大 Dream 演化关系/别名、专题及大型推断的复核目录和分片。与 dependency-versions、organization 的普通复核描述及 checkpoint 配套。
// 分片判断只产生局部结论；全局保留必须经证据绑定的分层综合。
// Shared dependency-triggered reviews of legacy evolution and model-authored topics.
// Decisions are append-only evidence-bound organization checkpoints, not new facts.
import {createHash} from 'node:crypto';
import {topicObjects,topicMemberRevision} from './topics.mjs';
import {createDependencyIndex,CURRENT_DEPENDENCY_SCHEMA,inferenceReviewDescriptors,createDependencyInputIndex} from './dependency-versions.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const sorted=xs=>[...new Set(xs)].sort();
const names=o=>[o?.subject,o?.from,o?.to,...(o?.participants??[]).map(p=>p.entity)].filter(Boolean);
export const evolutionKey=(kind,row)=>digest([kind,row.id??null,row.window,row.from,row.to,row.rel,row.entity,row.alias,row.quoteTurn,row.quote,row.turns]);
// Only input evidence and explicit context, never the inferred edge's own account/closure output.
export function createReviewDependency(raw,context){
 const objects=topicObjects(raw),revisions=new Map(),inputs=createDependencyInputIndex(raw);
 const version=createDependencyIndex({...context,links:(raw.links??[]).filter(l=>l.confidence==='explicit'&&l.via!=='evolution'),states:(raw.states??[]).filter(r=>r.via!=='evolution')},{version:CURRENT_DEPENDENCY_SCHEMA});
 const describe=(ids,surfaces=[])=>{const inputSet=inputs({members:ids,surfaces,expandMemberSurfaces:true}),members=inputSet.ids;return {inputSet,revision:digest([members.map(id=>{if(!revisions.has(id))revisions.set(id,objects.has(id)?topicMemberRevision(objects.get(id)):null);return [id,revisions.get(id)];}),version(members)])};};
 const dependency=(ids,surfaces)=>describe(ids,surfaces).revision;dependency.describe=describe;return dependency;
}
export function reviewDependency(raw,context,ids,surfaces=[]){return createReviewDependency(raw,context)(ids,surfaces);}
export function topicBasisForEvent(raw,context,topics,eventId){
 const out={},dependency=createReviewDependency(raw,context);for(const t of topics.values())if(t.lastEvent===eventId&&t.status==='active'&&t.members.length)out[t.id]={revision:digest([t.name,t.definition,t.members,t.parent]),dependency:dependency(t.members)};return out;
}
function reviewDecisions(objects,organizationEvents,evidenceOf){
 const decisions=new Map();for(const e of organizationEvents){const op=e.operation;if(op?.type!=='checkpoint'||!op.review)continue;const r=op.review;
  const ids=op.members??[],refs=e.memberRefs??[];
  if(e.sourcesValid===false||JSON.stringify(sorted(ids))!==JSON.stringify(refs.map(x=>x.id))||refs.some(x=>!objects.has(x.id)||topicMemberRevision(objects.get(x.id))!==x.revision))continue;
  if(evidenceOf){const key=r=>JSON.stringify([r.sourceId,r.sourceVersion]);if(JSON.stringify(sorted(ids.flatMap(id=>evidenceOf(objects.get(id))).map(key)))!==JSON.stringify(sorted((e.sourceRefs??[]).map(key))))continue;}
  if(!decisions.has(op.fingerprint))decisions.set(op.fingerprint,{target:r.target,revision:r.revision,decision:r.decision,members:sorted(ids),summary:r.summary});
 }
 return decisions;
}
// Single catalog for small and large inference reviews. No separate completion authority.
export function inferenceCatalog(read,organizationEvents,evidenceOf){
 const decisions=reviewDecisions(topicObjects(read.rawView??read.view),organizationEvents,evidenceOf),rows=[];
 for(const d of inferenceReviewDescriptors(read)){
  const row={target:'inference:'+d.kind+':'+d.row.id,kind:d.ids.length>64?'large_inference':d.kind,inferenceKind:d.kind,inferenceId:d.row.id,memberIds:d.ids,inputSet:d.inputSet,revision:d.fingerprint,dependencyVersion:d.revision,prior:d.op};
  rows.push(settleReview(row,decisions,true));
 }
 return rows;
}
export const isCatalogReview=type=>['topic','evolution_link','evolution_alias','large_inference'].includes(type);
export function reviewCatalog({ledger,raw,context,topicRows=[],topicEvents=[],organizationEvents=[],evidenceOf,enabled=true}){
 if(!enabled)return {rows:[],excluded:new Set(),invalid:[]};
 const objects=topicObjects(raw),dependency=createReviewDependency(raw,context),prefixes=new Map(),rows=[],excluded=new Set(),invalid=[];
 const known=new Map(topicEvents.map(e=>[e.eventId,e]));
 const decisions=reviewDecisions(objects,organizationEvents,evidenceOf);
 const add=(target,kind,descriptor,baseline,prior,key,generation)=>{
  const revision=digest(['review-generation/v2',generation,descriptor.revision]);
  const row=settleReview({target,kind,memberIds:descriptor.inputSet.ids,inputSet:descriptor.inputSet,revision,baseline,prior},decisions,descriptor.revision!==baseline);rows.push(row);
  if(key&&(row.status==='unsupported'||row.status==='needs_review'))excluded.add(key);
 };
 for(const [kind,items] of [['evolution_link',(raw.links??[]).filter(l=>l.via==='evolution'&&l.confidence!=='explicit')],['evolution_alias',(raw.possibleAliases??[]).filter(a=>a.via==='evolution')]])for(const item of items){
  if(!Number.isSafeInteger(item.window))continue;
  if(!prefixes.has(item.window)){const prefix=ledger.view({visible:n=>n<=(item.window+1)*ledger.opts.window});prefixes.set(item.window,{objects:topicObjects(prefix),dependency:createReviewDependency({...prefix,sourceDependencyVersions:raw.sourceDependencyVersions},{...prefix,sourceDependencyVersions:raw.sourceDependencyVersions})});}
  const prefix=prefixes.get(item.window),oldObjects=prefix.objects,surfaces=kind==='evolution_alias'?[item.entity,item.alias]:[];
  const ids=kind==='evolution_link'?sorted([item.from,item.to]):sorted([...oldObjects.values()].filter(o=>names(o).some(n=>surfaces.includes(n))||o.quoteTurn===item.quoteTurn).map(o=>o.id));
  if(!ids.length||ids.some(id=>!objects.has(id)||!oldObjects.has(id)))continue;
  const key=evolutionKey(kind,item),descriptor=dependency.describe(ids,surfaces),baseline=prefix.dependency(ids,surfaces);
  add(kind+':'+key,kind,descriptor,baseline,{...item},key,key);
 }
 for(const t of topicRows){const basis=known.get(t.lastEvent)?.reviewBasis?.[t.id];if(!basis||t.status!=='active'||!t.members.length)continue;
  const ids=sorted(t.members);if(ids.some(id=>!objects.has(id)))continue;
  const descriptor=dependency.describe(ids);add(t.id,'topic',descriptor,basis.dependency,{topicId:t.id,name:t.name,definition:t.definition,members:ids},null,[t.lastEvent,basis.revision]);
 }
 return {rows,excluded,invalid};
}
// A leaf checkpoint is not a global verdict. After every leaf is settled,
// reduce summaries in a bounded tree (fan-in 16); every internal fingerprint
// commits to the precise child verdicts and summaries. No leaf is silently dropped.
export const validReviewSummary=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=600&&!/[\u0000-\u001f\u007f]/u.test(s);
export function reviewParts(row){const parts=[];for(let i=0;i<row.memberIds.length;i+=64){const memberIds=row.memberIds.slice(i,i+64);parts.push({memberIds,fingerprint:digest(['catalog-review/v2',row.target,row.revision,memberIds]),part:i/64+1,total:Math.ceil(row.memberIds.length/64),phase:'evidence'});}return parts;}
function settleReview(row,decisions,stale){
 const leaves=reviewParts(row),multi=leaves.length>1,settled=[],pending=[];
 const lookup=(step,requiresSummary)=>{const d=decisions.get(step.fingerprint);return d?.target===row.target&&d.revision===row.revision&&['retain','unsupported'].includes(d.decision)&&JSON.stringify(d.members)===JSON.stringify(step.memberIds)&&(!requiresSummary||validReviewSummary(d.summary))?d:null;};
 const readStep=(step,requiresSummary)=>{const d=lookup(step,requiresSummary);if(!d){pending.push(step);return null;}settled.push(step.fingerprint);return {...step,decision:d.decision,summary:d.summary??''};};
 let level=leaves.map(p=>readStep(p,multi)),depth=0,verdict=null;
 // A negative local verdict is sufficient to quarantine; still record the complete
 // leaf coverage when the scheduler has examined the whole input generation.
 if(level.every(Boolean)){
  if(level.some(d=>d.decision==='unsupported'))verdict='unsupported';
  else if(!multi)verdict='retain';
  else while(level.length>1){
   depth++;const next=[];
   for(let i=0;i<level.length;i+=16){const children=level.slice(i,i+16),summaries=children.map(c=>({fingerprint:c.fingerprint,decision:c.decision,summary:c.summary}));const memberIds=children[0].memberIds.slice(0,1);const step={phase:'synthesis',part:i/16+1,total:leaves.length,level:depth,memberIds,summaries,fingerprint:digest(['catalog-synthesis/v1',row.target,row.revision,depth,summaries])};next.push(readStep(step,true));}
   if(next.some(x=>!x))break;
   if(next.some(x=>x.decision==='unsupported')){verdict='unsupported';break;}
   level=next;if(level.length===1)verdict='retain';
  }
 }
 // Count expected tree units, including not-yet-ready synthesis nodes.
 let total=leaves.length;for(let n=leaves.length;n>1;){n=Math.ceil(n/16);total+=n;}
 return {...row,status:verdict==='unsupported'?'unsupported':verdict==='retain'?'reviewed':stale?'needs_review':'current',reviewProgress:{completed:settled.length,total,skipped:verdict==='unsupported'?total-settled.length:0},settledParts:settled,pendingSteps:pending};
}
export function catalogReviewBatches(read){const objects=topicObjects(read.rawView??read.view),out=[];for(const row of read.view.reviewCatalog??[]){if(row.status!=='needs_review')continue;for(const part of row.pendingSteps??[]){const members=part.memberIds.map(id=>objects.get(id));if(members.some(x=>!x))continue;const {fingerprint}=part,ids=new Set(part.memberIds),multi=part.total>1;
 const prior=multi?{...row.prior,...(row.prior.members?{members:row.prior.members.filter(id=>ids.has(id))}:{}),...(row.prior.counterexamples?{counterexamples:row.prior.counterexamples.filter(id=>ids.has(id))}:{}),...(row.prior.identities?{identities:row.prior.identities.map(g=>({...g,members:g.members.filter(id=>ids.has(id))}))}:{}),totalMembers:row.memberIds.length}:row.prior;
 out.push({bucket:'review-'+fingerprint.slice(0,20),objects:members,fingerprint,review:{type:row.kind,id:row.inferenceKind&&row.kind!=='large_inference'?row.prior.id:row.target,target:row.target,revision:row.revision,prior,reason:'dependency_changed',inputRoles:Object.fromEntries(Object.entries(row.inputSet??{}).filter(([k])=>k!=='ids').map(([k,v])=>[k,v.filter(id=>ids.has(id))])),part:part.part,totalParts:part.total,phase:part.phase,...(part.phase==='synthesis'?{summaries:part.summaries,level:part.level}:{})}});}}return out;}
export function validReviewCheckpoint(view,op){const row=(view.reviewCatalog??[]).find(r=>r.target===op.review?.target&&r.revision===op.review?.revision);const step=row?.pendingSteps?.find(p=>op.fingerprint===p.fingerprint);return !!step&&row.status==='needs_review'&&['retain','unsupported'].includes(op.review.decision)&&!(row.inferenceKind&&step.total===1&&op.review.decision==='retain')&&JSON.stringify(sorted(op.members))===JSON.stringify(step.memberIds)&&(step.total<=1||validReviewSummary(op.review.summary));}
export function catalogCheckpointReview(batch,response){if(!batch.review||!['retain','unsupported'].includes(response.reviewDisposition))return {};return {review:{target:batch.review.target??batch.review.id,revision:batch.review.revision,decision:response.reviewDisposition,...(batch.review.totalParts>1?{summary:response.reviewSummary}:{})}};}
export function requiresReviewCheckpoint(view,op){return (view.reviewCatalog??[]).some(r=>r.status==='needs_review'&&r.pendingSteps?.some(p=>p.fingerprint===op.fingerprint));}

// Navigation-only subsets use the same catalog, fingerprints and pending steps.
export const inferenceReviewBatches=read=>catalogReviewBatches(read).filter(b=>['experience','relation_candidate','identity_candidate'].includes(b.review.type));
export const experienceReviewBatches=read=>inferenceReviewBatches(read).filter(b=>b.review.type==='experience');
