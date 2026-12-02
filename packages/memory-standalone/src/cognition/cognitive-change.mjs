// [V6 ARCH-NOTE] One candidate change preparation contract for product, replay
// and transaction admission. No I/O, model calls or independent authority here.
import {createHash} from 'node:crypto';
import {applyTopicOperation,topicObjects,topicMemberRevision} from './topics.mjs';
import {validateOrganization,organizationBatches} from './organization.mjs';
import {validateIdentityOperation} from './semantic-identities.mjs';
import {topicBasisForEvent,catalogCheckpointReview} from './review-catalog.mjs';
import {stampInference} from './dependency-versions.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const modelOperationTypes=new Set(['experience','identity_candidate','group','relation_candidate','note_context']);
export function prepareCognitiveChange(read,kind,operation,eventId,{model=false,allowed,modelTopic=model}={}){
 let affected,objects,dependencies=[],reviewBasis;
 if(kind==='topic'){
  objects=topicObjects(read.rawView??read.view);const r=applyTopicOperation(read.topicProjection.all,operation,eventId,objects);affected=r.affected;dependencies=r.dependencies;
  if(modelTopic){if(operation.op==='create'&&operation.members.length<2)throw Error('topic needs multiple observations');reviewBasis=topicBasisForEvent(read.rawView,read.view,r.all,eventId);}
 }else if(kind==='identity')({objects,affected}=validateIdentityOperation(read.rawView,operation));
 else if(kind==='organization'){
  if(model&&!modelOperationTypes.has(operation?.type))throw Error('model operation unavailable');
  if(['dependencyVersion','dependencySchema','revises'].some(k=>operation?.[k]!==undefined))throw Error('organization: dependency version is host-derived');
  const target=operation?.type==='checkpoint'?{...read.rawView,reviewCatalog:read.view.reviewCatalog}:operation?.type==='identity_candidate'?read.rawView:read.view;
  ({objects,affected}=validateOrganization(target,operation,read.view.groups));
  if(operation.type==='relation_candidate'&&(read.view.relationCandidates??[]).some(r=>r.id==='relcand:'+operation.id&&!(r.status==='pending'&&r.reviewReason)))throw Error('organization: candidate ID already used');
  if(operation.type==='relation_review'){const c=(read.view.relationCandidates??[]).find(r=>r.id==='relcand:'+operation.id);if(!c||c.status!=='pending'||c.reviewReason||JSON.stringify([c.from,c.to,c.rel,[...c.support].sort()])!==JSON.stringify([operation.from,operation.to,operation.rel,[...operation.support].sort()]))throw Error('organization: relation candidate unavailable or changed');}
 }else throw Error('unknown cognitive change kind');
 if(allowed&&affected.some(k=>!allowed.has(k)))throw Error('model used unavailable handle');
 const memberRefs=affected.map(id=>({id,revision:kind==='organization'&&['note_context','note_branch'].includes(operation.type)?objects.get(id).sourceMemberRevision??topicMemberRevision(objects.get(id)):topicMemberRevision(objects.get(id)),...(read.controlBindingOf?.(id)??{})}));
 return {objects,affected,memberRefs,dependencies,...(reviewBasis?{reviewBasis}:{}),operation:structuredClone(kind==='organization'?stampInference(read,operation,affected):operation)};
}
export const organizationEventId=(batch,kind,operation)=>'auto-'+digest([batch.fingerprint,kind,operation]).slice(0,48);
export function organizationCheckpoint(batch,response){return {type:'checkpoint',id:'batch-'+batch.bucket,fingerprint:batch.fingerprint,members:batch.objects.map(o=>o.id),...catalogCheckpointReview(batch,response)};}
// Review completion is decided by the actual catalog. A stale/invalid review
// checkpoint cannot suppress a pending step merely by repeating its fingerprint.
export function pendingOrganizationBatches(read,batches){const done=new Set((read.organizationEvents??[]).filter(e=>e.operation?.type==='checkpoint'&&e.sourcesValid!==false&&!e.operation.review).map(e=>e.operation.fingerprint));return batches.filter(b=>b.review||!done.has(b.fingerprint));}
export const nextOrganizationBatch=(read,batches)=>pendingOrganizationBatches(read,batches)[0];

// [V6 ARCH-NOTE] A review generation owns a target and dependency revision;
// synthesis fingerprints emerge only after its durable children settle.
export function organizationUnitOf(batch){
 const r=batch.review;
 return r?{id:digest(['review',r.target,r.revision]),type:'review',target:r.target,revision:r.revision}:
 {id:digest(['organization',batch.fingerprint]),type:'organization',fingerprint:batch.fingerprint};
}
export function organizationUnits(read){
 return [...new Map(pendingOrganizationBatches(read,organizationBatches(read)).map(b=>{const u=organizationUnitOf(b);return [u.id,u];})).values()];
}
export function organizationUnitObservation(read,unit){
 if(read.status==='needs_reform')return {status:'pending',progress:[]};
 if(unit.type==='review'){
  const row=(read.view.reviewCatalog??[]).find(r=>r.target===unit.target&&r.revision===unit.revision);
  if(!row)return {status:'superseded',progress:[]};
  return {status:['reviewed','unsupported','current'].includes(row.status)?'completed':'pending',progress:[...(row.settledParts??[])].sort()};
 }
 const batches=organizationBatches(read).filter(b=>!b.review);
 if(!batches.some(b=>b.fingerprint===unit.fingerprint))return {status:'superseded',progress:[]};
 return {status:pendingOrganizationBatches(read,batches).some(b=>b.fingerprint===unit.fingerprint)?'pending':'completed',progress:[]};
}
