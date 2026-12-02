// Source-grounded object identities are *derived hypotheses*, never a second fact store.
// The existing Dreaming projection transaction is their persistence boundary.
import {createHash} from 'node:crypto';
import {revisionHeads} from './object-recall.mjs';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,32);
const sourceKey=r=>JSON.stringify([r.sourceId,r.sourceVersion]);
export const objectKinds=Object.freeze(['fact','experience','event','state','relationship','preference','boundary','commitment','goal','decision','procedure','impression','shared_experience']);
export const objectStatuses=Object.freeze(['reported','pending','completed','cancelled','changed','conflict','unknown']);
export const objectOperations=Object.freeze(['create','revise','merge','split','relate']);
const statuses=objectStatuses;
const operations=objectOperations;
const day=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString().slice(0,10)===x;
function dedupe(refs){return [...new Map(refs.filter(Boolean).map(r=>[sourceKey(r),r])).values()];}
// Each quote is verified against the actual batch source; indices and spans are resolved by code.
export function groundedClaims(row,entries){
 const allowed=new Set(row.sources),claims=[];
 const rawClaims=Array.isArray(row.claims)&&row.claims.length?row.claims:(Array.isArray(row.object?.claims)?row.object.claims:[]);
 for(const q of rawClaims.slice(0,16)){
  if(!q||!allowed.has(q.source)||typeof q.quote!=='string'||!q.quote.trim()||q.quote.length>1600)continue;
  const e=entries[q.source-1],text=e?.text??'',start=text.indexOf(q.quote);
  if(start<0||text.indexOf(q.quote,start+1)>=0)continue;
  const quote=q.quote;claims.push({id:'cl-'+hash([sourceKey(e.sourceRef),start,quote]),sourceRef:e.sourceRef,span:[start,start+quote.length],spanUnit:'utf16',quote,speaker:e.speaker,recordedAt:e.time??null,modality:/听说|据说|可能|也许|假设|如果|梦见|猜/u.test(quote)?'uncertain':'reported'});
 }
 // Old provider contracts need not return claims: keep the original source link,
 // but never generate a fake verbatim quotation for a paraphrase.
 return [...new Map(claims.map(c=>[c.id,c])).values()];
}
/**
 * Audit a raw memory row against its compiled object to detect silent contract degradations:
 * missing `object`, invalid `kind`/`status`/`op`, missing grounded `claims`,
 * non-`create` operations lacking claims, or non-`create` operations downgraded to `create`.
 */
export function auditObjectContract(row,compiled){
 const hasObject=Boolean(row?.object&&typeof row.object==='object'&&!Array.isArray(row.object));
 const raw=hasObject?row.object:{};
 const missingObject=!hasObject;
 const invalidKind=hasObject&&!objectKinds.includes(raw.kind);
 const invalidStatus=hasObject&&!statuses.includes(raw.status);
 const invalidOp=hasObject&&!operations.includes(raw.op);
 const requestedOp=hasObject&&operations.includes(raw.op)?raw.op:null;
 const missingClaims=!Array.isArray(compiled?.claims)||compiled.claims.length===0;
 const nonCreateMissingClaims=Boolean(requestedOp&&requestedOp!=='create'&&missingClaims);
 const opDowngraded=Boolean(requestedOp&&requestedOp!=='create'&&compiled?.operation==='create');
 const reasons=[];
 if(missingObject)reasons.push('missing_object');
 if(invalidKind)reasons.push('invalid_kind');
 if(invalidStatus)reasons.push('invalid_status');
 if(invalidOp)reasons.push('invalid_op');
 if(missingClaims)reasons.push('missing_claims');
 if(nonCreateMissingClaims)reasons.push('non_create_missing_claims');
 if(opDowngraded)reasons.push('op_downgraded_to_create');
 const degraded=reasons.length>0;
 return {structured:!degraded,degraded,missingObject,invalidKind,invalidStatus,invalidOp,missingClaims,nonCreateMissingClaims,opDowngraded,reasons};
}
export function compileObject(row,entries,prior,{subjectId,scopeId}){
 const raw=row.object&&typeof row.object==='object'?row.object:{};
 const claims=groundedClaims(row,entries),refs=dedupe(row.sources.map(i=>entries[i-1]?.sourceRef));
 const ids=Array.isArray(raw.prior)?raw.prior:[],parents=ids.map(i=>Number.isSafeInteger(i)&&i>0?prior[i-1]:null);
 let op=operations.includes(raw.op)?raw.op:'create';
 // Never change stable identity based solely on a label, text match, or similarity.
 const parentSources=new Set(parents.flatMap(p=>(p?.memory?.object?.sourceRefs??p?.memory?.sourceRefs??[]).map(sourceKey)));
 const effReason=(typeof raw.reason==='string'&&raw.reason.trim()?raw.reason:(typeof row.reason==='string'&&row.reason.trim()?row.reason:''));
 const supported=claims.some(c=>!parentSources.has(sourceKey(c.sourceRef)))&&Boolean(effReason)&&ids.length===new Set(ids).size&&parents.every(p=>p?.memory?.object?.id);
 if(op!=='create'&&(!supported||(op==='revise'||op==='split'?parents.length!==1:op==='merge'?parents.length<2:!parents.length)))op='create';
 const lineage=op==='create'?[]:parents.map(p=>({id:p.memory.object.id,revision:p.ref}));
 // A separate flat supersedes instruction is a replacement proposal, not identity authority.
 // Keep its provenance even when the model has not supplied a valid object operation.
 const replacementParents=(Array.isArray(row.supersedes)?row.supersedes:[]).map(i=>Number.isSafeInteger(i)&&i>0?prior[i-1]:null).filter(p=>p?.memory?.object?.id&&p.ref);
 const replacements=[...new Map(replacementParents.map(p=>[p.ref,{id:p.memory.object.id,revision:p.ref}])).values()];
 const id=op==='revise'?lineage[0].id:'obj-'+hash([subjectId,scopeId,refs.map(sourceKey).sort(),row.text,claims.map(c=>c.id).sort(),lineage,op]);
 const validFrom=day(raw.validFrom)?raw.validFrom:null,validUntil=day(raw.validUntil)?raw.validUntil:null;
 const sourceTimes=[...row.sources.map(i=>Date.parse(entries[i-1]?.time)),...(op==='create'?[]:parents).map(p=>Date.parse(p.memory.object?.recordedAt)),...replacementParents.map(p=>Date.parse(p.memory.object?.recordedAt))].filter(Number.isFinite);
 const priorRefs=[...(op==='create'?[]:parents),...replacementParents].flatMap(p=>[...(p.memory.sourceRefs??[]),...(p.memory.object?.sourceRefs??[]),...(p.memory.priorSourceRefs??[])]);
 return {id,kind:objectKinds.includes(raw.kind)?raw.kind:'fact',operation:op,lineage,replacements,status:statuses.includes(raw.status)?raw.status:'unknown',statusAuthority:'model_hypothesis',reason:op==='create'?'':effReason.trim().slice(0,600),recordedAt:sourceTimes.length?new Date(Math.max(...sourceTimes)).toISOString():null,validFrom:validFrom&&(!validUntil||validFrom<=validUntil)?validFrom:null,validUntil:validUntil&&(!validFrom||validFrom<=validUntil)?validUntil:null,validityAuthority:'model_hypothesis',reviewAuthority:row.identityReview==='pass'?'model_reviewed_hypothesis':'unreviewed_hypothesis',claims,sourceRefs:dedupe([...refs,...priorRefs])};
}
// A view over already-authorized, committed projections. Both source time and
// caller-supplied commit boundary are enforced. No inferred state is promoted.
export function objectVersions(projections,{now,throughSequence=Infinity,visibleSource=()=>true}={}){
 const at=now==null?Infinity:Date.parse(now);if(Number.isNaN(at))throw Error('invalid as-of time');
 const rows=[];
 for(const [projectionId,entry] of projections){const p=entry?.projection;if(!p||!Number.isSafeInteger(entry.sequence)||entry.sequence>throughSequence)continue;
  for(const [i,m] of (p.payload?.memories??[]).entries()){
   const object=m.object;if(!object?.id||!Array.isArray(object.sourceRefs)||!object.sourceRefs.length||!object.sourceRefs.every(visibleSource)||(now!=null&&(!Number.isFinite(Date.parse(object.recordedAt))||Date.parse(object.recordedAt)>at)))continue;
   rows.push({...object,id:object.id,revision:`${projectionId}:${i}`,sequence:entry.sequence,text:m.text});
  }
 }
 return rows.sort((a,b)=>a.sequence-b.sequence||a.revision.localeCompare(b.revision));
}
export function objectView(rows){
 const byId=new Map(),byRevision=new Map();
 for(const r of rows){const list=byId.get(r.id)??[];list.push(r);byId.set(r.id,list);byRevision.set(r.revision,r);}
 const links=new Map(),affected=new Set(),missing=new Set();
 const add=(r,p,kind)=>{
  const other=byRevision.get(p.revision);
  if(!other||other.id!==p.id||other.sequence>=r.sequence||other.revision===r.revision){missing.add(r.id);return;}
  if(other.id===r.id)return;
  const link={from:other.id,to:r.id,fromRevision:other.revision,toRevision:r.revision,kind,authority:r.reviewAuthority==='model_reviewed_hypothesis'?'model_reviewed_hypothesis':'unreviewed_hypothesis'};
  affected.add(other.id);affected.add(r.id);
  for(const id of [other.id,r.id]){const m=links.get(id)??new Map();m.set(JSON.stringify(link),link);links.set(id,m);}
 };
 for(const r of rows){for(const p of r.lineage??[])if(p.id!==r.id)add(r,p,r.operation);for(const p of r.replacements??[])if(p.id!==r.id)add(r,p,'replacement_proposal');}
 return [...byId].map(([id,versions])=>{
  const {heads,conflict,missingParent}=revisionHeads(versions);const current=heads.at(-1)??versions.at(-1);
  const identityUncertain=conflict||missing.has(id)||affected.has(id)||versions.some(v=>['merge','split','relate'].includes(v.operation));
  const prospective=!identityUncertain&&['commitment','goal','event'].includes(current.kind)&&current.status==='pending'&&current.claims?.length?{id:'intent-'+id,objectId:id,revision:current.revision,status:'possible_pending',authority:'model_hypothesis',sourceRefs:current.sourceRefs,trigger:'relevant_context_or_confirmed_date'}:null;
  const identityLinks=[...(links.get(id)?.values()??[])];
  const linkedRevisions=identityLinks.map(l=>byRevision.get(l.from===id?l.toRevision:l.fromRevision)).filter(Boolean);
  const evidenceSourceRefs=dedupe([...versions.flatMap(v=>v.sourceRefs??[]),...linkedRevisions.flatMap(v=>v.sourceRefs??[])]);
  return {id,versions,current,identityUncertain,revisionConflict:conflict,missingParent:missingParent||missing.has(id),heads:heads.map(v=>v.revision),identityLinks,evidenceSourceRefs,prospective};
 });
}
